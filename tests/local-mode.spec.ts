import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { Setup } from '../src/app/setup.ts'
import { stateView, type HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError, type SetupProblem } from '../src/setup.ts'
import { testMachine, testDeployment } from './fixtures/deployment.ts'
import { agentVariables, workerBin, workerGitConfig } from '../src/infra/environment.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Commands } from '../src/infra/commands.ts'
import { apply as applyGithub, githubKind } from '../src/sources/github.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import type { SourceHost } from '../src/sources/host.ts'
import type { Deployment } from '../src/deployment.ts'
import { startRuntime } from './fixtures/host.ts'

const exec = promisify(execFile)
let dir: string
const signal = new AbortController().signal
const settings = (config: Record<string, unknown> = {}, enabled = true) => SettingsSchema.parse({
  sources: { github: { enabled, config } },
})
const localDeployment = (): Deployment => ({ ...testMachine({ stateDir: join(dir, 'state') }), mode: 'local' })

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'local-mode-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks() })

function fakeSetup(options: { spawn?: ReturnType<typeof vi.fn> } = {}) {
  const spawn = options.spawn ?? vi.fn()
  const subprocess = { spawn } as unknown as SubprocessRuntime
  const context = new Context()
  context.reflect.provide('subprocess', subprocess)
  const setup = new Setup({ context, machine: testMachine({ stateDir: join(dir, 'state') }), lifetime: signal, restart: vi.fn() })
  return { setup, spawn }
}

describe('local mode setup', () => {
  it('succeeds with an empty repository and does not probe gh even when a CLI is filled in', async () => {
    const { setup, spawn } = fakeSetup()
    try {
      expect(await setup.run(settings({ repository: '', cli: '/definitely/missing/gh' }))).toBe(true)
      expect(setup.deployment).toMatchObject({ mode: 'local' })
      expect(setup.deployment.repository).toBeUndefined()
      expect(setup.deployment.github).toBeUndefined()
      expect(setup.problem).toBeUndefined()
      expect(spawn).not.toHaveBeenCalled()
    } finally { setup.restore() }
  })

  it('writes a failing local gh shim and no github.com credential helper while keeping lark-cli and git isolation', async () => {
    const { setup } = fakeSetup()
    try {
      expect(await setup.run(settings({ repository: '', cli: '/definitely/missing/gh' }))).toBe(true)
      const bin = workerBin(join(dir, 'state'))
      expect(readFileSync(join(bin, 'gh'), 'utf8')).toContain('gh is unavailable in local mode: no GitHub repository is configured.')
      expect(() => readFileSync(join(bin, 'lark-cli'), 'utf8')).not.toThrow()
      const gitConfig = readFileSync(workerGitConfig(join(dir, 'state')), 'utf8')
      expect(gitConfig).not.toContain('credential "https://github.com"')
      expect(gitConfig).not.toContain('credentialHelper')
      const env = agentVariables(join(dir, 'state'))
      expect(env).toMatchObject({ GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GIT_CONFIG_GLOBAL: workerGitConfig(join(dir, 'state')), GIT_CONFIG_NOSYSTEM: '1' })
      await expect(exec(join(bin, 'gh'), ['api', 'user'])).rejects.toMatchObject({ code: 1, stderr: 'gh is unavailable in local mode: no GitHub repository is configured.\n' })
    } finally { setup.restore() }
  })

  it('keeps a filled repository validation failure paused instead of downgrading to local mode', async () => {
    const { setup, spawn } = fakeSetup()
    expect(await setup.run(settings({ repository: 'acme/widgets', cli: '' }))).toBe(false)
    expect(setup.configured()).toBe(false)
    expect(setup.problem).toMatchObject({ place: 'github', code: 'agentCliUnset' })
    expect(spawn).not.toHaveBeenCalled()
  })
  it('accepts an empty repository on save without probing gh, while a non-empty one still checks the account', async () => {
    const { setup, spawn } = fakeSetup()
    await expect(setup.checkAccounts('source:github', settings({ repository: '', cli: '/missing/gh' }))).resolves.toBeUndefined()
    expect(spawn).not.toHaveBeenCalled()
    await expect(setup.checkAccounts('source:github', settings({ repository: 'acme/widgets', cli: '' })))
      .rejects.toMatchObject({ place: 'github', code: 'agentCliUnset' })
  })
})

describe('local runtime', () => {
  it('starts the orchestrator and reports local ready while the GitHub source stays paused', async () => {
    const host = await startRuntime(undefined, { local: true })
    try {
      expect(host.runtime.configured()).toBe(true)
      expect(host.agents.has(host.runtime.masterId)).toBe(true)
      expect(host.runtime.deployment).toMatchObject({ mode: 'local' })
      expect(host.runtime.setupProblem).toBeUndefined()
      expect(host.runtime.health.runtime).toMatchObject({ state: 'ready', code: 'localModeReady' })
      expect((await host.api('GET', 'state')).body.setup).toMatchObject({ mode: 'local', accounts: null, problem: null })
    } finally { await host.stop() }
  })
})

describe('local github source', () => {
  it('reports local mode and does not poll or call gh', async () => {
    const store = new Store(join(dir, 'watch.sqlite'))
    store.saveSettings(settings())
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    const deployment = localDeployment()
    const commands = new Commands(() => deployment, {}, signal)
    const run = vi.spyOn(commands, 'run')
    const deps: SourceContextDeps = {
      store, engine: {} as never, outbox: {} as never, commands, sources, deployment, ready: Promise.resolve(), configured: () => true,
      receive: vi.fn(),
    }
    const host = { sources, context: kind => sourceContextOf(deps, kind) } as SourceHost
    const disposers: (() => unknown)[] = []
    applyGithub({ orchestrator: host, effect: (effect: () => () => unknown) => { const dispose = effect(); disposers.push(dispose); return dispose } } as never)
    try {
      await vi.waitFor(() => expect(board.all.github).toMatchObject({ state: 'paused', code: 'localMode' }))
      expect(run).not.toHaveBeenCalled()
    } finally {
      for (const dispose of disposers) await dispose()
      store.close()
    }
  })
})

describe('local mode management payload', () => {
  const runtime = (deployment: Deployment, configured: boolean, problem: SetupProblem | undefined, value = settings()) => ({
    store: { settings: () => value, tickets: { open: () => [] } },
    executor: { activeCount: () => 0 }, health: {}, machine: testMachine({ stateDir: join(dir, 'state') }), masterId: 'master',
    ready: Promise.resolve(), deployment, setupProblem: problem, feishuProblem: undefined, configured: () => configured,
  }) as unknown as HttpHost

  it('shows local ready with no setup problem and repository failure as a setup problem', () => {
    const local = stateView(runtime(localDeployment(), true, undefined))
    expect(local.setup).toMatchObject({ mode: 'local', accounts: null, problem: null })

    const problem = new SetupError('agentCliUnset').problem
    const failed = stateView(runtime(localDeployment(), false, problem, settings({ repository: 'acme/widgets', cli: '' })))
    expect(failed.setup).toMatchObject({ mode: 'repository', accounts: null, problem: { place: 'github', code: 'agentCliUnset' } })
  })
})
