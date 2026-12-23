/**
 * R4 §8.4: the SA trusted management intake. It runs in the QQ channel host AFTER transport authentication, bot/owner
 * ACL and source dedup, and BEFORE normal routing/model assembly. It consumes ONLY verified owner private messages,
 * talks to the core exclusively through the in-process `myFishCore.management` port, and produces structured
 * receipts. Management commands never create Tickets, never count as learning evidence, never become canonical
 * captures and never trigger a Brain decision; the intake has no sender and grants no model-facing tool.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  ManagementAuthContext,
  ManagementReceipt,
  MyFishCore,
  MyFishManagementCommand,
  InspectPreviewResult,
} from 'dsh-my-fish'
import type { MyFishOwnerPort } from '../app/views/myfish.ts'

export type { MyFishManagementCommand }

/** Runtime-validated view of the core's management surface (fail closed; a TS cast is never a validation). */
export interface ManagementSurface {
  parse(text: string): { ok: true; command: MyFishManagementCommand } | { ok: false; code: string }
  execute(command: MyFishManagementCommand, auth: ManagementAuthContext): Promise<ManagementReceipt | InspectPreviewResult | { ok: false; code: string }>
}

export type ManagementIntakeResult =
  | { readonly kind: 'receipt'; readonly command_id: string; readonly result: ManagementReceipt | InspectPreviewResult | { ok: false; code: string } }
  | { readonly kind: 'refused'; readonly code: string }

export interface MyFishManagementIntake {
  /** undefined = not a management command: the caller proceeds with ordinary routing. */
  handle(input: { text: string; actorId: string; channel: 'private' | 'group'; conversationId: string; ownerIds: readonly string[]; human: boolean; sourceEventRef: string; at: string }): Promise<ManagementIntakeResult | undefined>
}

interface RawManagementSurface {
  parse: (text: string) => unknown
  execute: (command: unknown, auth: unknown) => unknown
}

/** Structural validation of the core service object at the ctx boundary: unknown runtime shapes fail closed. */
export function validateManagementSurface(value: unknown): ManagementSurface | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { management?: unknown }
  const management = candidate.management
  if (typeof management !== 'object' || management === null) return undefined
  const surface = management as Partial<RawManagementSurface>
  if (typeof surface.parse !== 'function' || typeof surface.execute !== 'function') return undefined
  const raw = surface as RawManagementSurface
  return {
    parse: (text: string) => raw.parse(text) as ReturnType<ManagementSurface['parse']>,
    execute: (command, auth) => raw.execute(command, auth) as ReturnType<ManagementSurface['execute']>,
  }
}

/** The real core surface is read from the DSH context; unvalidated objects never reach the intake. */
export function coreManagementSurface(ctx: Context): () => ManagementSurface | undefined {
  return () => validateManagementSurface(ctx.get('myFishCore' as never))
}

/**
 * A shape-valid core object (`MyFishCore`) may still be some other plugin's service; a snapshot probe binds the
 * contract shape (the same check the snapshot source performs) before the management surface is accepted.
 */
export function validateMyFishCoreShape(value: unknown): value is MyFishCore {
  if (typeof value !== 'object' || value === null) return false
  const core = value as Partial<MyFishCore>
  if (typeof core.revision !== 'string' || typeof core.snapshot !== 'function') return false
  const probe = (core.snapshot as NonNullable<MyFishCore['snapshot']>)({ role: 'brain', audience: 'private', at: '1970-01-01T00:00:00.000Z' })
  if (typeof probe !== 'object' || probe === null) return false
  const snapshot = probe as unknown as Record<string, unknown>
  if (typeof snapshot.revision !== 'string' || typeof snapshot.personaRevision !== 'string'
    || typeof snapshot.diaryRevision !== 'string' || typeof snapshot.moodRevision !== 'string'
    || !Array.isArray(snapshot.sections)
    || (snapshot.moodAsOf !== null && typeof snapshot.moodAsOf !== 'string')
    || (snapshot.audience !== 'group' && snapshot.audience !== 'owner_private' && snapshot.audience !== 'task_private')) return false
  return validateManagementSurface(value) !== undefined
}

/**
 * R5 §4.2/§5.3: the ONE deployment management owner. `ownerIds` stays a task/ACL allow-list; only the explicitly
 * configured manager may run MyFish management commands. An unbound manager (empty) handles nothing — fail closed.
 */
export function createMyFishManagementIntake(deps: {
  surface: () => ManagementSurface | undefined
  policyEpoch: (scope: string) => number
  managementOwnerId?: () => string
  now?: () => string
}): MyFishManagementIntake {
  const now = deps.now ?? (() => new Date().toISOString())
  return {
    async handle(input) {
      // Owner private channel, real human event, explicit single manager grant — anything else is ordinary traffic.
      const manager = (deps.managementOwnerId?.() ?? '').trim()
      if (input.channel !== 'private' || input.human !== true || manager === '' || input.actorId !== manager) return undefined
      const surface = deps.surface()
      if (surface === undefined) return undefined
      const parsed = surface.parse(input.text)
      if (!parsed.ok) {
        // NOT_A_COMMAND means ordinary chat — undefined hands the message back to the normal Router path.
        return parsed.code === 'NOT_A_COMMAND' ? undefined : { kind: 'refused', code: parsed.code }
      }
      // The management receipt binds the CURRENT policy epoch of the conversation scope it arrived on.
      const auth: ManagementAuthContext = {
        actor: 'owner',
        audience: 'owner_private',
        sourceEventRef: input.sourceEventRef,
        policyEpoch: deps.policyEpoch(`qq:private:${input.conversationId}`),
        at: now(),
      }
      // Intake-level execution guard: every write command must carry an explicit expiry that has not passed.
      const command: MyFishManagementCommand = parsed.command
      const expiresAt = command.verb === 'approve-sample' || command.verb === 'revoke-sample' ? command.expires_at : undefined
      if (expiresAt !== undefined && new Date(expiresAt).getTime() < new Date(auth.at).getTime()) {
        return { kind: 'receipt', command_id: input.sourceEventRef, result: { ok: false, code: 'COMMAND_EXPIRED' } }
      }
      const commandId = `${MANAGEMENT_COMMAND_PREFIX}${input.sourceEventRef}`
      return { kind: 'receipt', command_id: commandId, result: await surface.execute(command, auth) }
    },
  }
}

/**
 * R5 §5 / T05: runtime validation of the core's bounded owner port. A shape-valid snapshot/management core without the
 * durable-mode declaration or without every original admin method is refused (the page then reports the core as
 * unavailable). The T01 profile surface (`admin.profile` and `core.profileWrite`) is recognized and passed through
 * when present, but is not required here: legacy core mocks without it keep working read-only pages.
 */
export function validateMyFishOwnerPort(value: unknown): (MyFishOwnerPort & Pick<MyFishCore, 'management'>) | undefined {
  if (!validateMyFishCoreShape(value)) return undefined
  const core = value as unknown as { storage?: { mode?: unknown }; admin?: unknown; profileWrite?: unknown }
  const mode = core.storage?.mode
  if (mode !== 'domain' && mode !== 'memory' && mode !== 'injected') return undefined
  const admin = core.admin
  if (typeof admin !== 'object' || admin === null) return undefined
  for (const name of ['status', 'persona', 'personaHistory', 'diaryView', 'samplesView', 'forgetProgress'] as const) {
    if (typeof (admin as Record<string, unknown>)[name] !== 'function') return undefined
  }
  // T01 optional additions: when the object advertises them, they must be the real function shapes; never pass a
  // half-installed surface through (the profile routes then fail closed instead of crashing mid-write).
  const profile = (admin as Record<string, unknown>).profile
  if (profile !== undefined && typeof profile !== 'function') return undefined
  const profileWrite = core.profileWrite
  if (profileWrite !== undefined) {
    if (typeof profileWrite !== 'object' || profileWrite === null) return undefined
    for (const name of ['save', 'setStatus', 'updateOvSync'] as const) {
      if (typeof (profileWrite as Record<string, unknown>)[name] !== 'function') return undefined
    }
  }
  return value as unknown as MyFishOwnerPort & Pick<MyFishCore, 'management'>
}

export const MANAGEMENT_COMMAND_PREFIX = 'mgt-'
