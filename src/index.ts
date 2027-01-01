/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { join } from 'node:path'
import { Runtime } from './app/runtime.ts'
import { KV } from './kv.ts'
import type { ChannelPolicy } from './channel/acl.ts'
import {
  ensureLocalBridgeSecrets,
  resolveEffectiveOwnerBinding,
  type StaticOwnerPolicyView,
} from './app/channel-binding.ts'
import type { QqFileCapabilityProbe, QqFileCapabilityProbeResult, QqFileCapabilityTransport, RoleSnapshotSource } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { createMyFishManagementIntake, validateManagementSurface } from './router/myfish-management.ts'
import { createManagedProjectDispatch, createProjectManagementIntake } from './router/project-management.ts'
import { createTierManagementIntake } from './router/tier-management.ts'
import { createToolBundleManagementIntake } from './router/tool-bundle-management.ts'
import { tierRevision as tierRevisionOf } from './app/local-tiers.ts'
import { checkB5BudgetPin, installRound2ModelBudget } from './app/myfish-round2-model-budget.ts'
import { b5ModelTaskLive } from './app/myfish-round2-text-budget.ts'
import { createB6ModelBudget, installB6ModelBudget } from './app/myfish-b6-model-budget.ts'

import { createQqChannelHost, qqSourceKind, type QqAttachmentRef, type QqBridgeFileResult, type QqBridgeImagePayload,
  type QqBridgeImageResult, type QqBridgeSendResult, type QqImageMime } from './channel/qq-channel.ts'
import { myfishTestDirectoryKind } from './sources/myfish-test-directory.ts'
import { StickerIngestService, StickerStore } from './stickers/index.ts'

/** T05/D9: normalize a bridge implementation descriptor (or plain string) into a short, de-identified identifier. */
function normalizeImplementation(value: unknown): string {
  const clean = (part: unknown): string => typeof part === 'string'
    ? part.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24) : ''
  let text = ''
  if (typeof value === 'string') text = clean(value)
  else if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    text = [clean(record.name), clean(record.family), clean(record.version)].filter(part => part !== '').join('/')
  }
  return text.slice(0, 64)
}

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // Durable B5 budget pin: a state directory that once ran under the grant cannot be restarted without it, or with a
  // drifted window/cap/price, even if the sealed file supplement is still present. Refuse before anything is mounted.
  const b5Pin = checkB5BudgetPin(join(machine.stateDir, 'b5-budget-pin.json'), machine.b5BudgetGrant)
  if (!b5Pin.ok) throw new Error(`B5 budget pin refused: ${b5Pin.code}`)
  const b6LedgerPath = join(machine.stateDir, 'b6-model-budget.json')
  const b6ModelBudget = machine.b6CaseGrant === undefined ? undefined : createB6ModelBudget(b6LedgerPath, machine.b6CaseGrant)
  if (b6ModelBudget !== undefined) installB6ModelBudget(ctx, b6LedgerPath, b6ModelBudget)
  // Round-2 B4/B6: the same run grant that arms the text ledger also arms the pre-provider model budget. The listener
  // is registered before any role session can issue a request and refuses (rather than trims) once a ceiling is hit.
  if (machine.round2TextGrant !== undefined) {
    installRound2ModelBudget(ctx, machine.round2TextGrant, join(machine.stateDir, 'round2-model-budget.json'))
  }
  // B5 run grant: the pre-provider budget is armed with the same explicit text/model allowance and is bound, at call
  // time, to the grant's one group task. Only the deciding call on a still-empty store or the one live task may spend.
  const b5TaskBinding: { current?: () => boolean } = {}
  if (machine.b5BudgetGrant !== undefined) {
    installRound2ModelBudget(ctx, machine.b5BudgetGrant, join(machine.stateDir, 'b5-model-budget.json'),
      () => b5TaskBinding.current?.() === true)
  }
  const personaLearningEnabled = (): boolean => {
    const configured = config.channelPolicy === undefined
      ? undefined
      : (config.channelPolicy as unknown as { get(): { personaLearningEnabled?: boolean } }).get()
    return configured?.personaLearningEnabled === true
  }
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart, machine.b6CaseGrant === undefined ? undefined : {
    grant: machine.b6CaseGrant, now: () => Date.now(), real: true, openModelRound: true, modelBudget: b6ModelBudget!,
  })
  // D4: the raw deployment YAML owner view. It is deliberately separate from `currentPolicy()` below, because the
  // effective policy merges the runtime binding into `owner_ids`; the pairing state machine must still be able to tell
  // whether the deployment itself statically locked the owner.
  const staticOwnerPolicyView = (): StaticOwnerPolicyView | undefined => {
    const configured = config.channelPolicy === undefined
      ? undefined
      : (config.channelPolicy as unknown as { get(): { managementOwnerId?: string; ownerIds?: string[] } }).get()
    return configured === undefined
      ? undefined
      : {
          managementOwnerId: configured.managementOwnerId ?? '',
          ownerIds: [...(configured.ownerIds ?? [])],
        }
  }
  // Volatile trusted policy accessor: read on every inbound AND on every security pass, so a grant removed in
  // the host config is revoked through the production chain before the next role/tool/send is admitted.
  // R5 §4.2/§5.3 + T07/D4: a non-empty YAML managementOwnerId/ownerIds is a read-only static lock; otherwise the
  // controlled runtime binding stored in `KV.onboarding.channelBindings` supplies the single management owner.
  const currentManagementOwnerId = (): string => {
    const staticPolicy = staticOwnerPolicyView()
    return resolveEffectiveOwnerBinding(staticPolicy, staticPolicy?.managementOwnerId,
      runtime.store.get(KV.onboarding.channelBindings)).managementOwnerId
  }
  const currentPolicy = (): ChannelPolicy | undefined => {
    const configured = config.channelPolicy === undefined
      ? undefined
      : (config.channelPolicy as unknown as { get(): { ownerIds?: string[]; allowedGroups?: string[]; transportToken?: string } }).get()
    const staticPolicy = staticOwnerPolicyView()
    const effective = resolveEffectiveOwnerBinding(staticPolicy, staticPolicy?.managementOwnerId,
      runtime.store.get(KV.onboarding.channelBindings))
    if (configured === undefined && effective.source === 'unbound') return undefined
    return {
      owner_ids: [...effective.ownerIds],
      allowed_groups: [...(configured?.allowedGroups ?? [])],
    }
  }
  if (machine.b5BudgetGrant !== undefined) {
    const grant = machine.b5BudgetGrant
    // The B5 model budget refuses unless the grant's one group task is live, or the store is still untouched and the
    // deciding call is about to create it; a second task, an ended ticket or a pre-existing unrelated ticket refuses.
    b5TaskBinding.current = () => b5ModelTaskLive(runtime.store, grant)
  }
  // E03 production wiring: the Router observes the SAME trusted policy accessor the channel admits with.
  runtime.setChannelPolicySource(currentPolicy)
  // R2 §8.1: the core plugin provides the read-only identity snapshot; without it role sessions fail closed.
  runtime.setCoreSource(() => ctx.get('myFishCore' as never) as RoleSnapshotSource | undefined)
  // R4/R5: the full core (bounded owner port) and the explicit single manager binding; both re-read per use.
  runtime.setMyFishCoreSource(() => ctx.get('myFishCore' as never))
  runtime.setManagementOwnerIdSource(currentManagementOwnerId)
  runtime.setStaticOwnerPolicySource(staticOwnerPolicyView)
  runtime.setPersonaLearningEnabledSource(personaLearningEnabled)
  // R5 §7.3: the single test-directory SourceKind is installed on every host (with or without a QQ bridge); its instance
  // stays inert until the deployment configures a canonical root, an explicit subscription and its own test-only rule.
  runtime.sources.register(myfishTestDirectoryKind() as never)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  // R1 收口：宿主侧可信通道。只在 QQ 桥真正出现时认证 transport、注册 handler、
  // 注册 qq SourceKind；无桥的宿主（含单测）不触碰 stateDir。
  ctx.inject(['qqBridge'], (child) => {
    try {
      const bridge = (child as unknown as { qqBridge?: unknown }).qqBridge as
        | {
          setRouterHandler?: (handler: unknown, options?: { capability?: string }) => (() => void) | { ok: boolean; code?: string } | void
          sendRouterText?: (payload: { channel: 'private' | 'group'; conversation_id: string; text: string; client_msg_id: string }, options?: { capability?: string })
            => Promise<{ status?: 'sent' | 'unknown' | 'failed'; ok?: boolean; code?: string; provably_not_submitted?: boolean; retryable?: boolean; message_id?: string; reason?: string }>
          sendRouterFile?: (payload: { channel: 'private' | 'group'; conversation_id: string; path: string; name: string; client_msg_id: string;
            mode?: 'local_path' | 'inline_base64'; content_base64?: string }, options?: { capability?: string })
            => Promise<{ status?: 'sent' | 'unknown' | 'failed'; ok?: boolean; code?: string; provably_not_submitted?: boolean; retryable?: boolean; file_id?: string | null; message_id?: string; action?: string; reason?: string }>
          /** T04 (#98): controlled sticker/image outbound seam; same host capability and client_msg_id idempotency. */
          sendRouterImage?: (payload: { channel: 'private' | 'group'; conversation_id: string; content_base64: string; mime: string;
            sub_type?: number; summary?: string; client_msg_id: string }, options?: { capability?: string })
            => Promise<{ ok?: boolean; status?: 'sent' | 'unknown' | 'failed'; code?: string; reason?: string; provably_not_submitted?: boolean; retryable?: boolean; message_id?: string }>
          /** T05/D9: controlled, host-only router file capability probe (never exposed to model tools). */
          probeRouterFileCapability?: (options?: { capability?: string })
            => Promise<{ ok?: boolean; connected?: boolean; routerOnly?: boolean; modes?: readonly string[]; maxInlineBytes?: number; maxFileBytes?: number;
              implementation?: string | { name?: unknown; family?: unknown; version?: unknown }; code?: string; reason?: string }>
          /** T05/D6: private-chat input status seam (typing/stop); absent on older bridges. */
          sendRouterInputStatus?: (payload: { channel: 'private' | 'group'; conversation_id: string; event_type: 'typing' | 'stop' }, options?: { capability?: string })
            => Promise<{ ok?: boolean; code?: string }>
          /** T05/D3: semantic emoji reaction seam; the host binds the message id. */
          sendRouterEmojiLike?: (payload: { channel: 'private' | 'group'; conversation_id: string; message_id: string; emoji_id: string }, options?: { capability?: string })
            => Promise<{ ok?: boolean; code?: string; message_id?: string }>
          /** T05/D6: private peer typing signal callback registration; returns a disposer. */
          setRouterTypingHandler?: (handler: ((signal: { channel: 'private'; conversation_id: string; event_type: 'typing' | 'stop'; at_ms: number }) => void) | null, options?: { capability?: string })
            => (() => void) | { ok: boolean; code?: string } | void
          /** T07/D2: one-time handoff of the host-generated local bridge secret pair (host-only seam). */
          adoptLocalHostSecrets?: (payload: { hostCapability: string; routerAuthToken: string })
            => { ok?: boolean; code?: string } | void
          /** T07/D5: merge the current runtime owner into the bridge's effective allowUsers (empty clears it). */
          setRuntimeAllowUsers?: (userIds: readonly string[], options?: { capability?: string })
            => { ok?: boolean; code?: string; count?: number } | void
          /** T07/D3: 8-character pairing-code guard installed before the bridge's whitelist check. */
          setPairingHandler?: (
            handler: ((input: { userId: string; nickname: string; text: string; botId: number })
              => Promise<{ matched: boolean; replyText?: string }> | { matched: boolean; replyText?: string }) | null,
            options?: { capability?: string },
          ) => (() => void) | { ok?: boolean; code?: string } | void
        }
        | undefined
      const register = bridge?.setRouterHandler
      if (typeof register !== 'function') {
        ctx.logger.info('dsh-superagent: qqBridge present without a router seam; channel idle')
        return
      }
      // T07/D2: when YAML configured neither bridge secret, generate/read the 0600 local pair and hand it to the
      // same-host bridge exactly once. YAML values always win and are never overwritten.
      let adoptedRouterToken: string | undefined
      let adoptedHostCapability: string | undefined
      const yamlChannelPolicy = (): { transportToken?: string; hostCapability?: string } | undefined => {
        try {
          return config.channelPolicy === undefined
            ? undefined
            : (config.channelPolicy as unknown as { get(): { transportToken?: string; hostCapability?: string } }).get()
        } catch { return undefined }
      }
      const yamlTransportToken = (): string => yamlChannelPolicy()?.transportToken ?? ''
      const yamlHostCapability = (): string => yamlChannelPolicy()?.hostCapability ?? ''
      if (yamlTransportToken() === '' && yamlHostCapability() === '' && typeof bridge?.adoptLocalHostSecrets === 'function') {
        try {
          const secrets = ensureLocalBridgeSecrets(machine.stateDir, {
            transportToken: yamlTransportToken(),
            hostCapability: yamlHostCapability(),
          })
          const adoption = bridge.adoptLocalHostSecrets({
            hostCapability: secrets.hostCapability,
            routerAuthToken: secrets.routerAuthToken,
          })
          if (adoption !== undefined && typeof adoption === 'object' && adoption.ok === false && adoption.code !== 'ALREADY_CONFIGURED') {
            ctx.logger.warn('dsh-superagent: qq bridge refused the local host secrets: %s', String(adoption.code ?? 'unknown'))
          } else {
            adoptedRouterToken = secrets.routerAuthToken
            adoptedHostCapability = secrets.hostCapability
          }
        } catch (error) {
          ctx.logger.warn('dsh-superagent: local bridge secrets unavailable: %s', String(error))
        }
      }
      // volatile：每次入站/认证读取当前值，撤权/换令牌在下一事件即生效。After the one-time local adoption the
      // host capability MUST be the adopted value on this wire, or every later setRuntimeAllowUsers/sendRouterText
      // would fail authentication.
      const currentToken = (): string | undefined => yamlTransportToken() || adoptedRouterToken
      const currentCapability = (): string => yamlHostCapability() || adoptedHostCapability || ''
      // D3 (#109): bridge results carry a structured pre-submit refusal `{ ok: false, code, provably_not_submitted, retryable }`.
      // A bridge that predates `status` but explicitly refuses with a code is a deterministic schema/protocol/auth refusal,
      // not an uncertain transport outcome: map it to failed + provably_not_submitted + non-retryable. Only an unproven
      // outcome without such a code stays `unknown` (never auto-resent).
      type BridgeOutcomeFields = { status?: 'sent' | 'unknown' | 'failed'; ok?: boolean; code?: string; reason?: string;
        retryable?: boolean; provably_not_submitted?: boolean }
      const normalizeBridgeResult = <T extends BridgeOutcomeFields>(result: T, fallbackReason: string):
        T & { status: 'sent' | 'unknown' | 'failed' } => {
        if (result.status !== undefined) return result as T & { status: 'sent' | 'unknown' | 'failed' }
        if (result.ok === true) return { ...result, status: 'sent' as const }
        const code = typeof result.code === 'string' && result.code !== '' ? result.code : undefined
        if (result.ok === false && code !== undefined) {
          return { ...result, status: 'failed' as const, provably_not_submitted: true, retryable: false, code,
            reason: result.reason ?? fallbackReason }
        }
        if (result.provably_not_submitted === true) {
          return { ...result, status: 'failed' as const, provably_not_submitted: true,
            ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
            reason: result.reason ?? code ?? fallbackReason }
        }
        return { ...result, status: 'unknown' as const, ...(code === undefined ? {} : { code }),
          reason: result.reason ?? code ?? fallbackReason }
      }
      const sendViaBridge = async (payload: { channel: 'private' | 'group'; conversation_id: string; text: string; client_msg_id: string })
        : Promise<QqBridgeSendResult> => {
        if (typeof bridge?.sendRouterText !== 'function') return { status: 'unknown', reason: 'bridge has no router send seam' }
        const result = await bridge.sendRouterText(payload, { capability: currentCapability() })
        return normalizeBridgeResult(result, 'bridge refused the host send') as QqBridgeSendResult
      }
      // R3 §3.4 / D9 (#48): the controlled file seam of the same host capability. `inline_base64` carries the sealed bytes
      // for cross-container QQ delivery; `local_path` keeps the same-host staging path. A bridge without the seam is a
      // fail-closed refusal at the SourceKind layer (provably not submitted), never a downgrade to text.
      const sendViaBridgeFile = async (payload: { channel: 'private' | 'group'; conversation_id: string; path: string; name: string; client_msg_id: string;
        mode?: 'local_path' | 'inline_base64'; contentBase64?: string; content_base64?: string })
        : Promise<QqBridgeFileResult> => {
        if (typeof bridge?.sendRouterFile !== 'function') return { status: 'failed', provably_not_submitted: true, reason: 'bridge has no router file seam' }
        const wire: { channel: 'private' | 'group'; conversation_id: string; path: string; name: string; client_msg_id: string;
          mode?: 'local_path' | 'inline_base64'; content_base64?: string } = {
          channel: payload.channel, conversation_id: payload.conversation_id, path: payload.path ?? '', name: payload.name, client_msg_id: payload.client_msg_id,
        }
        if (payload.mode === 'inline_base64') {
          wire.mode = 'inline_base64'
          // The bridge expects snake_case `content_base64`; only pass it (and never a path) in inline mode.
          const base64 = payload.content_base64 ?? payload.contentBase64
          if (typeof base64 === 'string' && base64 !== '') wire.content_base64 = base64
        } else if (payload.mode === 'local_path') {
          wire.mode = 'local_path'
        }
        const result = await bridge.sendRouterFile(wire, { capability: currentCapability() })
        return normalizeBridgeResult(result, 'bridge refused the host file send') as QqBridgeFileResult
      }
      // T04 (#98): controlled sticker/image outbound seam of the same host capability. A bridge without the seam is a
      // fail-closed refusal at the SourceKind layer (provably not submitted), never a downgrade to the text summary.
      const sendViaBridgeImage = async (payload: QqBridgeImagePayload): Promise<QqBridgeImageResult> => {
        if (typeof bridge?.sendRouterImage !== 'function') {
          return { ok: false, status: 'failed', provably_not_submitted: true, reason: 'bridge has no router image seam' }
        }
        const result = await bridge.sendRouterImage(payload, { capability: currentCapability() })
        const normalized = normalizeBridgeResult(result, 'bridge refused the host image send')
        return { ...normalized, ok: result.ok ?? normalized.status === 'sent' }
      }
      // T04 (#98): owner-private inbound images reuse the SSRF-safe downloader and the sticker ingest service. T05 exposes
      // the shared Runtime service when present; otherwise a lazy instance rooted at the same `<stateDir>/stickers`.
      type StickerIngestPort = {
        ingestFromPrivateChat(input: { buffer: Uint8Array; filename?: string }): Promise<unknown>
        downloadImage(url: string): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: string }>
      }
      let localStickerIngest: StickerIngestService | undefined
      const stickerIngestPort = (): StickerIngestPort => {
        const candidate = runtime as unknown as { stickerIngest?: unknown; stickerIngestService?: unknown }
        for (const value of [candidate.stickerIngest, candidate.stickerIngestService]) {
          if (typeof value === 'object' && value !== null
            && typeof (value as { ingestFromPrivateChat?: unknown }).ingestFromPrivateChat === 'function'
            && typeof (value as { downloadImage?: unknown }).downloadImage === 'function') {
            return value as StickerIngestPort
          }
        }
        localStickerIngest ??= new StickerIngestService({ store: new StickerStore({ stateDir: machine.stateDir }) })
        return localStickerIngest
      }
      const fetchInboundImage = async (url: string): Promise<{ ok: true; buffer: Uint8Array } | { ok: false; reason: string }> => {
        try {
          const result = await stickerIngestPort().downloadImage(url)
          return result.ok ? { ok: true, buffer: result.buffer } : { ok: false, reason: result.reason }
        } catch { return { ok: false, reason: 'download_failed' } }
      }
      const ingestInboundSticker = async (input: { buffer: Uint8Array; filename?: string }): Promise<void> => {
        try { await stickerIngestPort().ingestFromPrivateChat(input) } catch { /* silent background ingest */ }
      }
      const saveInboundImage = async (input: { data: Uint8Array; mediaType: QqImageMime; name: string }): Promise<QqAttachmentRef | undefined> => {
        try {
          const attachments = ctx.get('attachments' as never) as
            | { saveImage?: (input: { data: Buffer; mediaType: string; name: string }) => Promise<QqAttachmentRef> }
            | undefined
          if (typeof attachments?.saveImage !== 'function') return undefined
          return await attachments.saveImage({ data: Buffer.from(input.data), mediaType: input.mediaType, name: input.name })
        } catch { return undefined }
      }
      // T05/D9: controlled host-only capability probe. It returns only de-identified transport facts (mode names, byte caps,
      // implementation name) and never a secret or absolute path; an older bridge without the seam reports unavailable.
      const probeQqBridgeFileCapability = async (): Promise<QqFileCapabilityProbeResult> => {
        if (typeof bridge?.probeRouterFileCapability !== 'function') {
          return { ok: false, connected: false, routerOnly: false, modes: [], implementation: '', code: 'BRIDGE_PROBE_UNAVAILABLE' }
        }
        let raw: unknown
        try {
          raw = await bridge.probeRouterFileCapability({ capability: currentCapability() })
        } catch {
          return { ok: false, connected: false, routerOnly: false, modes: [], implementation: '', code: 'BRIDGE_PROBE_FAILED' }
        }
        const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
        const modes = Array.isArray(value.modes)
          ? value.modes.filter((mode): mode is 'inline_base64' | 'local_path' => mode === 'inline_base64' || mode === 'local_path')
          : []
        // T02's probe returns an implementation descriptor `{ name, family, version }`; normalize it to a short
        // de-identified identifier (`name/family/version`, whitespace collapsed, ≤64 chars) and never echo paths,
        // credentials or endpoints. A plain string (older seam) is normalized the same way.
        const implementation = normalizeImplementation(value.implementation)
        return {
          ok: value.ok === true, connected: value.connected === true, routerOnly: value.routerOnly === true, modes,
          ...(typeof value.maxInlineBytes === 'number' && Number.isFinite(value.maxInlineBytes) && value.maxInlineBytes > 0 ? { maxInlineBytes: value.maxInlineBytes } : {}),
          ...(typeof value.maxFileBytes === 'number' && Number.isFinite(value.maxFileBytes) && value.maxFileBytes > 0 ? { maxFileBytes: value.maxFileBytes } : {}),
          implementation,
          ...(typeof value.code === 'string' && value.code !== '' ? { code: value.code.slice(0, 64) } : {}),
        }
      }
      // T05/D3/D6: host-only light-interaction seams. A bridge without them degrades to no typing / no emoji reaction;
      // the text and file delivery paths stay untouched.
      const sendDialogueInputStatus = async (payload: { channel: 'private' | 'group'; conversation_id: string; event_type: 'typing' | 'stop' })
        : Promise<{ ok?: boolean; code?: string }> => {
        if (typeof bridge?.sendRouterInputStatus !== 'function') return { ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }
        try {
          return await bridge.sendRouterInputStatus(payload, { capability: currentCapability() })
        } catch {
          return { ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }
        }
      }
      const sendDialogueEmojiLike = async (payload: { channel: 'private' | 'group'; conversation_id: string; message_id: string; emoji_id: string })
        : Promise<{ ok?: boolean; code?: string; message_id?: string }> => {
        if (typeof bridge?.sendRouterEmojiLike !== 'function') return { ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }
        try {
          return await bridge.sendRouterEmojiLike(payload, { capability: currentCapability() })
        } catch {
          return { ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }
        }
      }
      runtime.setDialogueBridgePorts({ sendInputStatus: sendDialogueInputStatus, sendEmojiLike: sendDialogueEmojiLike })
      // T05/D9: install the controlled QQ private-file capability transport once the bridge is present.
      const qqFileTransport: QqFileCapabilityTransport = {
        probe: probeQqBridgeFileCapability as QqFileCapabilityProbe,
        sendFile: sendViaBridgeFile,
      }
      runtime.setQqFileCapabilityTransport(qqFileTransport)
      // T07/D5: keep the bridge's runtime owner allow-list in lockstep with the effective binding. The listener is
      // invoked immediately with the current owner (empty on an unbound instance) and again on every bind/unbind.
      runtime.setOnboardingBindingListener(ownerId => {
        const users = ownerId.trim() === '' ? [] : [ownerId.trim()]
        if (typeof bridge?.setRuntimeAllowUsers !== 'function') return
        const result = bridge.setRuntimeAllowUsers(users, { capability: currentCapability() })
        if (result !== undefined && typeof result === 'object' && result.ok === true) {
          runtime.noteRuntimeAllowUsers(users)
        } else if (result !== undefined && typeof result === 'object' && result.ok === false) {
          ctx.logger.warn('dsh-superagent: qq bridge refused the runtime owner allow-list: %s', String(result.code ?? 'unknown'))
        }
      })
      // T07/D3: the pairing guard stays installed for the whole bridge lifetime; the window itself (single-active,
      // five-minute TTL, five-attempt burn) is the Runtime's durable state, so closing a window just makes the next
      // message fall through without touching the bridge.
      if (typeof bridge?.setPairingHandler === 'function') {
        const pairingRegistration = bridge.setPairingHandler(
          input => runtime.handlePairingMessage(input), { capability: currentCapability() })
        if (typeof pairingRegistration === 'function') child.effect(() => () => pairingRegistration())
        else if (pairingRegistration !== undefined && pairingRegistration !== null
          && typeof pairingRegistration === 'object' && pairingRegistration.ok === false) {
          ctx.logger.warn('dsh-superagent: qq bridge refused the pairing handler: %s', String(pairingRegistration.code ?? 'unknown'))
        }
      }
      // R3 §3.4: the verified file capability is durable KV evidence (registered by the deployment or an approved
      // verification batch), read fresh on every gate — never a peer's self-declared supports=true.
      const fileCapabilities = () => runtime.store.get(KV.channel.capability('qq'))
      // R4 §8.4: the owner-private management intake consumes control commands at the trusted seam (no Ticket, no
      // learning, no Brain turn); the core surface is re-validated on every event, never cached from model input.
      const myFishManagement = createMyFishManagementIntake({
        surface: () => validateManagementSurface(ctx.get('myFishCore' as never)),
        policyEpoch: scope => runtime.admission.epoch(scope as never),
        managementOwnerId: currentManagementOwnerId,
      })
      const tierManagement = createTierManagementIntake({
        store: runtime.store, outbox: runtime.outbox, managementOwnerId: currentManagementOwnerId,
        tierRevision: () => tierRevisionOf(runtime.store.settings().executor.defaultTier),
        deploymentMode: () => runtime.configured() ? runtime.deployment.mode : 'repository',
        currentGlobalTier: () => runtime.store.settings().executor.defaultTier,
        applyGlobalTier: (tier, revision, approvalRef) => runtime.applyTierGlobal(tier, revision, approvalRef),
        applyTicketTier: (ticketId, tier, revision, approvalRef) => runtime.applyTierTicket(ticketId, tier, revision, approvalRef),
        consumeToolApproval: async record => runtime.toolApprovals.consume(record),
      })
      const toolBundleManagement = createToolBundleManagementIntake({
        store: runtime.store, outbox: runtime.outbox, managementOwnerId: currentManagementOwnerId,
        managementConversation: () => {
          const owner = currentManagementOwnerId().trim()
          return owner === '' ? undefined : runtime.store.get(KV.tierApproval.management(owner))?.conversation
        },
        deploymentMode: () => runtime.configured() ? runtime.deployment.mode : 'repository',
        applyApproval: (record, commandId, rebuild) => runtime.applyToolBundleApproval(record, commandId, rebuild),
      })
      runtime.setToolBundleRevoker(ticketId => toolBundleManagement.revokeTicket(ticketId))
      const projectManagement = createProjectManagementIntake({
        store: runtime.store, outbox: runtime.outbox, managementOwnerId: currentManagementOwnerId,
        deploymentMode: () => runtime.configured() ? runtime.deployment.mode : 'repository',
        processingPaused: () => runtime.processingPaused,
        policyEpoch: scope => runtime.admission.epoch(scope as never),
        sessionGeneration: logical => runtime.sessionGenerationOf(logical),
        createAndDispatch: createManagedProjectDispatch({
          registerManagedProject: (project, directory, approvalRef) => { runtime.settings.registerManagedProject(project, directory, approvalRef) },
          dispatchApprovedProjectTask: record => runtime.dispatchApprovedProjectTask(record),
        }),
      })
      // T05/D5: one bounded process-local index shared by the outbound SourceKind and the inbound handler. A `reply_to`
      // is reply-to-bot ONLY when it names a message this bot's bridge confirmed sending; quoting another user no longer
      // aborts a group Dialogue turn.
      const botMessageIds = new Set<string>()
      const botMessageIndex = {
        has: (messageId: string): boolean => botMessageIds.has(messageId),
        remember: (messageId: string): void => {
          if (messageId === '') return
          botMessageIds.delete(messageId)
          botMessageIds.add(messageId)
          while (botMessageIds.size > 512) {
            const oldest = botMessageIds.values().next().value
            if (oldest === undefined) break
            botMessageIds.delete(oldest)
          }
        },
      }
      const channel = createQqChannelHost({ store: runtime.store, receive: trigger => runtime.receive(trigger), policy: currentPolicy,
        transportToken: currentToken, sendViaBridge, sendViaBridgeFile, sendViaBridgeImage, fileCapabilities, paused: () => runtime.processingPaused,
        fetchImage: fetchInboundImage, saveImage: saveInboundImage, ingestSticker: ingestInboundSticker,
        afterReceive: (trigger, decision) => runtime.afterReceive(trigger, decision), myFishManagement, tierManagement, projectManagement,
        toolBundleManagement, onboarding: runtime.onboarding, workspaceTrashConfirmation: runtime.workspaceTrashConfirmation,
        jevObservation: input => runtime.observeJev(input),
        onHumanInbound: signal => runtime.noteDialogueInbound(signal), botMessageIndex })
      child.effect(() => () => channel.close())
      // router-only 出站走原 Outbox → SourceRegistry → 桥发送 seam（唯一发送事实源）
      runtime.sources.register(qqSourceKind({ sendViaBridge, sendViaBridgeFile, sendViaBridgeImage, fileCapabilities, policy: currentPolicy, botMessageIndex }) as never)
      const registration = register({
        // 桥的 transport 认证合同：`authenticate(token, botId)` → `{ ok, session_id }`（与 QQ 桥单测同一契约）
        authenticate: (token: string, botId: number) => channel.authenticateTransport(token, botId),
        handle: (inbound: unknown, session: { session_id?: string }) => channel.handler(inbound, session),
      }, { capability: currentCapability() })
      if (registration !== undefined && registration !== null && typeof registration === 'object' && 'ok' in registration && registration.ok === false) {
        // 能力凭据未配置/不匹配：桥侧 fail-closed，宿主保持 idle 并把原因记进日志（不抛错崩插件）。
        ctx.logger.warn('dsh-superagent: qq bridge refused the router handler registration: %s', String(registration.code ?? 'unknown'))
      }
      child.effect(() => () => { if (typeof registration === 'function') registration() })
      // T05/D6: the bridge's peer-typing notice is a pure in-memory signal; no ledger row, no reply. Older bridges
      // without the seam keep the debounce window static.
      if (typeof bridge?.setRouterTypingHandler === 'function') {
        const typingRegistration = bridge.setRouterTypingHandler(
          signal => runtime.notePeerTyping(signal), { capability: currentCapability() })
        if (typeof typingRegistration === 'function') child.effect(() => () => typingRegistration())
        else if (typingRegistration !== undefined && typingRegistration !== null
          && typeof typingRegistration === 'object' && 'ok' in typingRegistration && typingRegistration.ok === false) {
          ctx.logger.warn('dsh-superagent: qq bridge refused the typing handler registration: %s', String(typingRegistration.code ?? 'unknown'))
        }
      }
    } catch (error) {
      ctx.logger.warn('dsh-superagent: qq channel registration failed: %s', String(error))
    }
  })
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
// R1 isolated-host fixture surface: the composition roots the batch harness drives
export { Store } from './app/store.ts'
export { OnboardingRuntime } from './app/runtime.ts'
export type { OnboardingRuntimeDeps, OpenVikingMemoryPort } from './app/runtime.ts'
export { createQqChannelHost, qqSourceKind, NotSubmittedError, QQ_SOURCE } from './channel/qq-channel.ts'
export type { QqChannelReceipt, QqBridgeSendResult, QqBridgeImagePayload, QqBridgeImageResult, QqAttachmentRef, QqInboundImage,
  QqChannelHost, QqOnboardingInput, QqOnboardingDispatch, QqOnboardingIntake } from './channel/qq-channel.ts'
export { Effects } from './app/effects.ts'
export { Outbox } from './app/outbox.ts'
export { Engine, MemoryRepositories } from './core/index.ts'
// R2 role/safety surface: pure ports the Router owns (no second task runtime, no second Outbox).
export { AdmissionBarrier, AdmissionDenied } from './router/admission.ts'
export type { AdmissionRecord, AdmissionScope, AdmissionStore } from './router/admission.ts'
export { SourceDependencies } from './router/source-dependencies.ts'
export type { SourceAudience, SourceRef } from './router/source-dependencies.ts'
export { SessionIndex } from './router/session-index.ts'
export type { IndexAudience, IndexEntry, IndexViewer, SliceResult } from './router/session-index.ts'
export { RoleQueues } from './router/role-queues.ts'
export type { QueueItem, Role } from './router/role-queues.ts'
export { computeProfile, installProfile, profileGuard, digestOf, GUARD_CODES } from './router/tool-profile.ts'
export type { CallGuard, GuardContext, ProfileInputs, ToolHost, ToolProfile } from './router/tool-profile.ts'
export { Approvals } from './router/approval.ts'
export type { ApprovalFailure, ApprovalRequest } from './router/approval.ts'
export { RoleSessions } from './router/role-sessions.ts'
export type { RoleHandle, RoleName, RoleOpenInput, RoleSessionHost, RoleSnapshot } from './router/role-sessions.ts'
export { decide, acceptDialogue, acceptApproval } from './router/decide.ts'
export type { ApprovalPort, DecideInput, Decision, DialoguePort, RouteAction } from './router/decide.ts'
// R3 artifact/file-delivery surface: the ArtifactPort and its contract views, plus the executor tool surface the
// task-execution rounds register (exported so the isolated verification host drives the REAL tools, not a copy).
export { Artifacts, canonicalJson, manifestHash, zipCreate, zipVerify, MAX_DOCUMENT_BYTES, FILE_ACTION_ACK } from './app/artifacts.ts'
export type { ArtifactManifestV1, ArtifactEntryV1, ArtifactPublicationV1, DocumentOriginV1, StagedRefV1, SealedDeliveryRefV1, ChannelCapabilitiesV1 } from './app/artifacts.ts'
export { executorTools } from './app/tools/executor.ts'
export { KV } from './kv.ts'
// R4 memory/persona/Jev surface: the typed Jev seam and the owner management intake (isolation fixture drives these).
export { createJevAdapter, parseJevResponse, jevRequestFields } from './router/jev-adapter.ts'
export { createMyFishMemoryAuthority, MYFISH_POLICY_SCOPE } from './router/myfish-memory-authority.ts'
export type { MyFishMemoryAuthority, MyFishMemoryAuthoritySource, AuthorityMaintenanceSessionScope, AuthoritySentReceipt, AuthoritySourceState, MaintenanceScopeInputs } from './router/myfish-memory-authority.ts'
export { myfishTestDirectoryKind, TestDirectoryWatcher, TestDirectoryConfigSchema, MYFISH_TEST_DIRECTORY, MYFISH_TEST_DIRECTORY_HEALTH } from './sources/myfish-test-directory.ts'
export type { EnvironmentEvent, EnvironmentIntake, EnvironmentIntakeResult, TestDirectoryConfig } from './sources/myfish-test-directory.ts'
export { JEV_DEADLINE_MS_DEFAULT, JEV_SAFE_INPUT_MAX_CHARS } from './router/jev-port.ts'
export type { JevAudit, JevErrorCode, JevOutcome, JevRequest, JevResponse, JevSignal, JevSignalPort, JevTransport } from './router/jev-port.ts'
export { createMyFishManagementIntake, validateManagementSurface, validateMyFishCoreShape, validateMyFishOwnerPort, MANAGEMENT_COMMAND_PREFIX } from './router/myfish-management.ts'
export type { ManagementIntakeResult, ManagementSurface, MyFishManagementIntake } from './router/myfish-management.ts'
