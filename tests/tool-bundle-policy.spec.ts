import { describe, expect, it } from 'vitest'
import { CustomBundleSchema, ExecutorConfigSchema, isPermanentlyDeniedWorkerTool } from '../src/policy.ts'
import {
  BUILT_IN_WORKER_BUNDLES,
  DEFAULT_WORKER_BASE_TOOLS,
  PARENT_WORKER_DELEGATION_TOOLS,
  classifyBundleRequest,
  resolveEffectiveWorkerTools,
} from '../src/router/tool-bundle-policy.ts'

const customBundle = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: `Bundle ${id}`, description: `Tools for ${id}`, tools: [`${id}_tool`], ...overrides,
})
const executor = (input: Record<string, unknown> = {}) => ExecutorConfigSchema.parse(input)

describe('custom worker bundle settings', () => {
  it('parses multiple slots, applies defaults, and preserves local project compatibility', () => {
    const parsed = executor({
      localProjects: { demo: '/srv/demo' },
      webResearchEnabled: true,
      networkDeniedProjects: ['offline'],
      customBundles: [customBundle('docs'), customBundle('scripts', { minTier: 'workspace-write', approvalMode: 'brain' })],
    })
    expect(parsed.localProjects).toEqual({ demo: '/srv/demo' })
    expect(parsed.webResearchEnabled).toBe(true)
    expect(parsed.networkDeniedProjects).toEqual(['offline'])
    expect(parsed.customBundles).toMatchObject([
      { id: 'docs', enabled: true, minTier: 'read-only', requiresNetwork: false, approvalMode: 'human' },
      { id: 'scripts', enabled: true, minTier: 'workspace-write', requiresNetwork: false, approvalMode: 'brain' },
    ])
    expect(executor().customBundles).toEqual([])
    expect(executor().webResearchEnabled).toBe(false)
    expect(executor().networkDeniedProjects).toEqual([])
    expect(() => executor({ customBundles: Array.from({ length: 17 }, (_, index) => customBundle(`slot_${index}`)) })).toThrow()
  })

  it('rejects reserved and duplicate bundle ids', () => {
    for (const id of ['fs_write', 'shell_exec', 'web_research']) {
      expect(() => CustomBundleSchema.parse(customBundle(id))).toThrow()
    }
    expect(() => executor({ customBundles: [customBundle('docs'), customBundle('docs')] })).toThrow('Duplicate custom bundle IDs')
  })

  it('rejects permanently denied control and plugin-management tools in custom bundles', () => {
    for (const tool of ['ask_user_question', 'present', 'schedule_create', 'create_goal', 'plugin_manager', 'dev_inject_plugin']) {
      expect(isPermanentlyDeniedWorkerTool(tool)).toBe(true)
      expect(() => CustomBundleSchema.parse(customBundle('unsafe', { tools: [tool] }))).toThrow()
    }
  })
})

describe('worker bundle policy', () => {
  it('keeps defaults, intersects ticket authorization with the current tier, and strips delegation for subagents', () => {
    const settings = executor({ customBundles: [customBundle('danger', { minTier: 'danger-full-access' })] })
    const parent = resolveEffectiveWorkerTools({
      allowedBundles: ['fs_write', 'shell_exec', 'danger'], executor: settings, tier: 'workspace-write',
    })
    expect(parent).toEqual(expect.arrayContaining([...DEFAULT_WORKER_BASE_TOOLS, ...PARENT_WORKER_DELEGATION_TOOLS, 'write', 'edit', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill']))
    expect(parent).not.toContain('danger_tool')
    const child = resolveEffectiveWorkerTools({
      allowedBundles: ['fs_write', 'shell_exec'], executor: settings, tier: 'workspace-write', isSubagent: true,
    })
    expect(child).toEqual(expect.arrayContaining([...DEFAULT_WORKER_BASE_TOOLS, ...BUILT_IN_WORKER_BUNDLES.fs_write, ...BUILT_IN_WORKER_BUNDLES.shell_exec]))
    for (const tool of PARENT_WORKER_DELEGATION_TOOLS) expect(child).not.toContain(tool)
    const readOnly = resolveEffectiveWorkerTools({ allowedBundles: ['fs_write', 'shell_exec'], executor: settings, tier: 'read-only' })
    expect(readOnly).toEqual(expect.arrayContaining([...DEFAULT_WORKER_BASE_TOOLS, ...PARENT_WORKER_DELEGATION_TOOLS]))
    expect(readOnly).not.toContain('write')
    expect(readOnly).not.toContain('bash')
  })

  it('allows read-only web research orthogonally when enabled and blocks it for denied projects', () => {
    const settings = executor({ webResearchEnabled: true, networkDeniedProjects: ['offline'] })
    const allowed = resolveEffectiveWorkerTools({ allowedBundles: ['web_research'], executor: settings, project: 'demo', tier: 'read-only' })
    expect(allowed).toEqual(expect.arrayContaining([...DEFAULT_WORKER_BASE_TOOLS, 'web_search', 'web_fetch']))
    expect(allowed).not.toContain('write')
    expect(allowed).not.toContain('bash')
    const denied = resolveEffectiveWorkerTools({ allowedBundles: ['web_research'], executor: settings, project: 'offline', tier: 'read-only' })
    expect(denied).not.toContain('web_search')
    expect(denied).not.toContain('web_fetch')
    expect(classifyBundleRequest({ bundles: ['web_research'], executor: settings, project: 'offline', currentTier: 'read-only' }))
      .toEqual({ kind: 'refused', bundles: ['web_research'], code: 'PROJECT_NETWORK_DENIED' })
  })

  it('routes pool-in same-tier Brain bundles, human bundles, and out-of-tier requests distinctly', () => {
    const settings = executor({ webResearchEnabled: true, customBundles: [
      customBundle('brain_docs', { approvalMode: 'brain' }),
      customBundle('human_docs'),
      customBundle('write_docs', { minTier: 'workspace-write', approvalMode: 'brain' }),
    ] })
    expect(classifyBundleRequest({ bundles: ['brain_docs', 'web_research'], executor: settings, currentTier: 'read-only' }))
      .toEqual({ kind: 'brain', bundles: ['brain_docs', 'web_research'] })
    expect(classifyBundleRequest({ bundles: ['human_docs'], executor: settings, currentTier: 'read-only' }))
      .toMatchObject({ kind: 'owner', reason: 'HUMAN_APPROVAL_REQUIRED' })
    expect(classifyBundleRequest({ bundles: ['write_docs'], executor: settings, currentTier: 'read-only' }))
      .toMatchObject({ kind: 'owner', reason: 'CROSS_TIER' })
    expect(classifyBundleRequest({ bundles: ['not_configured'], executor: settings, currentTier: 'read-only' }))
      .toMatchObject({ kind: 'owner', reason: 'OUTSIDE_DEPLOYMENT_POOL' })
    const unsafeSettings = { ...settings, customBundles: [...settings.customBundles, {
      id: 'unsafe', name: 'Unsafe', description: 'Invalid runtime data', tools: ['ask_user'], enabled: true,
      minTier: 'read-only' as const, requiresNetwork: false, approvalMode: 'brain' as const,
    }] }
    expect(classifyBundleRequest({ bundles: ['unsafe'], executor: unsafeSettings, currentTier: 'read-only' }))
      .toMatchObject({ kind: 'refused', code: 'PERMANENTLY_DENIED_WORKER_TOOL' })
    expect(resolveEffectiveWorkerTools({ allowedBundles: ['unsafe'], executor: unsafeSettings, tier: 'read-only' })).not.toContain('ask_user')
  })
})
