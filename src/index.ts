/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { createQqChannelPort } from './channel/qq-channel.ts'
import type { ChannelPolicy } from './channel/acl.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  // R1-W1-4：宿主侧 ChannelPort。只在 QQ 桥真正出现时打开账本与注册 handler，
  // 无桥的宿主（含单测）不触碰 stateDir。
  ctx.inject(['qqBridge'], (child) => {
    try {
      const bridge = (child as unknown as { qqBridge?: unknown }).qqBridge as
        | { setRouterHandler?: (handler: (inbound: unknown) => Promise<unknown>) => (() => void) | void }
        | undefined
      const register = bridge?.setRouterHandler
      if (typeof register !== 'function') {
        ctx.logger.info('dsh-superagent: qqBridge present without a router seam; channel idle')
        return
      }
      // volatile：每次入站读取当前值，撤权/收紧在下一事件即生效。
      const currentPolicy = (): ChannelPolicy | undefined => {
        const configured = config.channelPolicy === undefined
          ? undefined
          : (config.channelPolicy as unknown as { get(): { ownerIds?: string[]; allowedGroups?: string[] } }).get()
        return configured === undefined
          ? undefined
          : { owner_ids: [...(configured.ownerIds ?? [])], allowed_groups: [...(configured.allowedGroups ?? [])] }
      }
      const channel = createQqChannelPort(machine.stateDir, { policy: currentPolicy })
      child.effect(() => () => channel.close())
      const off = register((inbound: unknown) => channel.handler(inbound))
      child.effect(() => () => { if (typeof off === 'function') off() })
    } catch (error) {
      ctx.logger.warn('dsh-superagent: qq channel registration failed: %s', String(error))
    }
  })
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
