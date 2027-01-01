/**
 * Historical acceptance boundary (audit-reliability-and-runtime-refactor D7 Step 1 / docs #119).
 *
 * M34, B4, B5, B6, Round-2 and MYFISH_TEST_DIRECTORY were introduced as isolated run-only verification paths. They are
 * collected here behind one explicit port so QQ/Worker production code can depend on a single interface. The default
 * implementation (`NOOP_ACCEPTANCE_ADAPTER`) is disabled. Runtime composition may resolve the compatibility adapter
 * (`createLegacyAcceptanceAdapter`), which is inert unless one of the existing explicit switches or durable records is
 * present; callers that need hard isolation can pass `NOOP_ACCEPTANCE_ADAPTER` explicitly.
 *
 * The legacy adapter maps the EXISTING run-only switches (Machine grants, programmatic b6Isolation, persisted M34/B5/
 * Round-2 records) onto the same port. It deliberately preserves the previous acceptance semantics so the existing
 * contract tests stay valid; when the adapter is off, persisted acceptance state/permit branches are not consulted.
 */
import s from '@deepseek-ai/schemastery'
import { KV } from '../kv.ts'
import { MYFISH_TEST_DIRECTORY, type EnvironmentEvent } from '../sources/myfish-test-directory.ts'
import type { OutboundMessage } from '../core/index.ts'
import type { B6ActionClaim, B6ActionGrant, B6ActionOwnerAuthority } from './myfish-b6-action-budget.ts'
import { bindB6ActionTicket, claimB6ActionEvent, createB6ActionTextReservation } from './myfish-b6-action-budget.ts'
import type { B6ModelBudget } from './myfish-b6-model-budget.ts'
import {
  bindM34Artifact, bindM34Ticket, claimM34RunPermit, createM34Gates, deliveryTargetDigest, m34InboundView, m34PermitActive, parseM34RunPermit,
  type M34Gates, type M34OutboxGate,
} from './m34-run-permit.ts'
import {
  B5_FILE_SUPPLEMENT_EXPIRES_AT, MYFISH_FILE_MAX_BYTES, MYFISH_FILE_REGULAR_MAX_BYTES, hasB5FileSupplementMarker,
  type B5FileSupplement, type MyFishFileGate,
} from './myfish-file-gate.ts'
import {
  createRound2TextReservation, hasRound2TextBudgetMarker, isValidRound2Limits,
  type B5BudgetGrant, type Round2GrantLimits, type Round2TextGrant,
} from './myfish-round2-text-budget.ts'
import type { Store } from './store.ts'

/** The configuration fields owned by the historical acceptance boundary (also used as the Config schema fragment). */
export const acceptanceConfigFields = {
  requireB5FileSupplement: s.boolean().default(false),
  round2TextGrant: s.object({
    runId: s.string(), scenario: s.union(['B4', 'B6'] as const),
    ownerId: s.string(), caseStartedAt: s.string(),
    limits: s.object({
      maxRequests: s.number(), maxInputTokens: s.number(), maxOutputTokens: s.number(), maxSpendUsd: s.number(),
      inputUsdPerMillion: s.number(), outputUsdPerMillion: s.number(),
    }),
  }),
  b6CaseGrant: s.object({
    runId: s.string(), authorizationRef: s.string(), ownerId: s.string(), rootId: s.string(),
    subscriptionId: s.string(), ruleId: s.string(), caseStartedAt: s.string(), expiresAt: s.string(),
  }),
  b5BudgetGrant: s.object({
    runId: s.string(), authorizationRef: s.string(),
    ownerId: s.string(), groupId: s.string(),
    caseStartedAt: s.string(), expiresAt: s.string(),
    provider: s.string(), model: s.string(),
    maxTextAttempts: s.number().min(1).max(8).step(1),
    maxGenerationRequests: s.number().min(1).max(24).step(1),
    maxInputTokens: s.number().min(1).max(64_000).step(1),
    maxOutputTokens: s.number().min(1).max(6_400).step(1),
    maxSpendUsd: s.number().min(0.000001).max(1),
    inputUsdPerMillion: s.number().min(0.000001),
    outputUsdPerMillion: s.number().min(0.000001),
  }),
  b5FileSupplement: s.object({
    runId: s.string(), authorizationRef: s.string(), priorAttempts: s.number().min(4).max(4),
    ownerId: s.string(), groupId: s.string(),
    expiresAt: s.string(), caseStartedAt: s.string(),
    ticketId: s.string(), assignmentId: s.string(), ownerEpoch: s.number().min(1).step(1),
    intentId: s.string(), approvalId: s.string(),
    manifestId: s.string(), manifestRevision: s.number().min(1).step(1), manifestDigest: s.string(),
    packageArtifactId: s.string(), packageSha256: s.string(), bytes: s.number().min(1).max(65_536).step(1),
    filename: s.string(), deliveryKey: s.string(),
  }),
}

/** Parsed historical switches retained on the deployment Machine for the existing composition-root contracts. */
export interface AcceptanceMachineConfig {
  requireB5FileSupplement?: boolean
  b5FileSupplement?: B5FileSupplement
  b5BudgetGrant?: B5BudgetGrant
  round2TextGrant?: Round2TextGrant
  b6CaseGrant?: B6ActionGrant
}

export interface AcceptanceConfigInput {
  readonly requireB5FileSupplement?: unknown
  readonly round2TextGrant?: unknown
  readonly b6CaseGrant?: unknown
  readonly b5BudgetGrant?: unknown
  readonly b5FileSupplement?: unknown
}

const B6_AUTHORIZATION_REF = '.verification/r4-r5/approved-ov-b6-20261130/preflight.md#L3'
const B6_RUN_ID = /^r4r5-\d{8}T\d{6}Z-[0-9a-f]{8}$/u
const B6_APPROVED_AT = Date.parse('2026-11-30T19:02:20+08:00')
const B6_EXPIRES_AT = Date.parse('2026-12-02T18:00:00+08:00')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const nonEmpty = <T>(value: T | undefined): T | undefined =>
  value === undefined || (isRecord(value) && Object.keys(value).length === 0) ? undefined : value

/**
 * Parse and validate the historical acceptance switches exactly as `machineOf` did before the boundary extraction.
 * Unknown/incomplete shapes keep the same refusal messages; a schema-parsed DeploymentConfig is the expected input.
 */
export function parseAcceptanceMachineConfig(config: AcceptanceConfigInput): AcceptanceMachineConfig {
  const requireB5FileSupplement = config.requireB5FileSupplement === true
  const textGrantRaw = config.round2TextGrant === undefined ? undefined : (() => {
    const value = config.round2TextGrant
    if (!isRecord(value)) return value
    const { limits, ...rest } = value
    return limits === undefined || (isRecord(limits) && Object.keys(limits).length === 0) ? rest : value
  })()
  const textGrantInput = nonEmpty(textGrantRaw)
  const textGrant = textGrantInput === undefined ? undefined : (() => {
    if (!isRecord(textGrantInput)) throw new Error('round2TextGrant is incomplete: runId, scenario, ownerId and caseStartedAt are all required')
    const { runId, scenario, ownerId, caseStartedAt, limits } = textGrantInput
    if (typeof runId !== 'string' || (scenario !== 'B4' && scenario !== 'B6') || typeof ownerId !== 'string'
      || typeof caseStartedAt !== 'string') {
      throw new Error('round2TextGrant is incomplete: runId, scenario, ownerId and caseStartedAt are all required')
    }
    const bound = limits === undefined || (isRecord(limits) && Object.keys(limits).length === 0) ? undefined : limits
    if (bound !== undefined && !isValidRound2Limits(bound)) {
      throw new Error('round2TextGrant limits are invalid or exceed the authorized ceiling')
    }
    return { runId, scenario, ownerId, caseStartedAt, ...(bound === undefined ? {} : { limits: bound as Round2GrantLimits }) } satisfies Round2TextGrant
  })()
  const fileSupplementInput = nonEmpty(config.b5FileSupplement)
  const fileSupplement = fileSupplementInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'priorAttempts', 'ownerId', 'groupId', 'expiresAt', 'caseStartedAt', 'ticketId',
      'assignmentId', 'ownerEpoch', 'intentId', 'approvalId', 'manifestId', 'manifestRevision', 'manifestDigest',
      'packageArtifactId', 'packageSha256', 'bytes', 'filename', 'deliveryKey'] as const
    const input = isRecord(fileSupplementInput) ? fileSupplementInput : {}
    const missing = keys.filter(key => input[key] === undefined)
    if (missing.length) throw new Error(`b5FileSupplement is incomplete: ${missing.join(', ')}`)
    return { ...(input as unknown as B5FileSupplement), priorAttempts: 4 as const }
  })()
  if (textGrant !== undefined && (!requireB5FileSupplement || fileSupplement !== undefined)) {
    throw new Error('B4/B6 text grant requires run-only file mode without a B5 file grant')
  }
  const b6CaseInput = nonEmpty(config.b6CaseGrant)
  const b6CaseGrant = b6CaseInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'ownerId', 'rootId', 'subscriptionId', 'ruleId', 'caseStartedAt', 'expiresAt'] as const
    const input = isRecord(b6CaseInput) ? b6CaseInput : {}
    const missing = keys.filter(key => input[key] === undefined)
    if (missing.length) throw new Error(`b6CaseGrant is incomplete: ${missing.join(', ')}`)
    const runId = input.runId as string
    const authorizationRef = input.authorizationRef as string
    const ownerId = input.ownerId as string
    const rootId = input.rootId as string
    const subscriptionId = input.subscriptionId as string
    const ruleId = input.ruleId as string
    const caseStartedAt = input.caseStartedAt as string
    const expiresAt = input.expiresAt as string
    const started = Date.parse(caseStartedAt)
    const expires = Date.parse(expiresAt)
    if (!B6_RUN_ID.test(runId)) throw new Error('b6CaseGrant runId must match the run id format')
    if (authorizationRef !== B6_AUTHORIZATION_REF) throw new Error('b6CaseGrant authorizationRef does not match the approved B6 action card')
    if (!/^\d+$/u.test(ownerId)) throw new Error('b6CaseGrant ownerId must be numeric')
    if (!/^\/[^\0\r\n]*$/u.test(rootId)) throw new Error('b6CaseGrant rootId must be an absolute path')
    if (subscriptionId === '' || ruleId === '') throw new Error('b6CaseGrant subscriptionId and ruleId are required')
    if (!Number.isFinite(started) || started < B6_APPROVED_AT) throw new Error('b6CaseGrant caseStartedAt precedes approval')
    if (!Number.isFinite(expires) || expires <= started || expires > B6_EXPIRES_AT) throw new Error('b6CaseGrant expiresAt is outside the approved window')
    return {
      runId, authorizationRef, ownerId, rootId, subscriptionId, ruleId, caseStartedAt, expiresAt,
    } satisfies B6ActionGrant
  })()
  const b5BudgetInput = nonEmpty(config.b5BudgetGrant)
  const b5Budget = b5BudgetInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'ownerId', 'groupId', 'caseStartedAt', 'expiresAt', 'provider', 'model',
      'maxTextAttempts', 'maxGenerationRequests', 'maxInputTokens', 'maxOutputTokens', 'maxSpendUsd',
      'inputUsdPerMillion', 'outputUsdPerMillion'] as const
    const input = isRecord(b5BudgetInput) ? b5BudgetInput : {}
    const missing = keys.filter(key => input[key] === undefined)
    if (missing.length) throw new Error(`b5BudgetGrant is incomplete: ${missing.join(', ')}`)
    return { ...(input as unknown as B5BudgetGrant), scenario: 'B5' as const }
  })()
  if (b5Budget !== undefined && textGrant !== undefined) throw new Error('b5BudgetGrant cannot be combined with a B4/B6 text grant')
  // A B4 run must bind its own numbers: inheriting the legacy pair envelope would run past the action card's caps.
  if (textGrant?.scenario === 'B4' && textGrant.limits === undefined) {
    throw new Error('round2TextGrant for B4 must bind limits (requests, input/output tokens, spend and prices)')
  }
  if (b6CaseGrant !== undefined && (textGrant !== undefined || b5Budget !== undefined || fileSupplement !== undefined)) {
    throw new Error('b6CaseGrant cannot be combined with round2TextGrant, b5BudgetGrant or b5FileSupplement')
  }
  if (b5Budget !== undefined && !requireB5FileSupplement) throw new Error('b5BudgetGrant requires explicit run-only file mode')
  if (b5Budget !== undefined && b5Budget.authorizationRef.trim() === '') throw new Error('b5BudgetGrant requires a non-empty authorizationRef')
  if (b5Budget !== undefined && (b5Budget.provider.trim() === '' || b5Budget.model.trim() === '')) {
    throw new Error('b5BudgetGrant requires an exact provider and model')
  }
  if (fileSupplement !== undefined && !requireB5FileSupplement) throw new Error('B5 file supplement requires explicit run-only file mode')
  if (fileSupplement !== undefined && b5Budget === undefined) throw new Error('b5FileSupplement requires the matching b5BudgetGrant for its text and model spend')
  if (b5Budget !== undefined && fileSupplement !== undefined
    && (b5Budget.runId !== fileSupplement.runId || b5Budget.ownerId !== fileSupplement.ownerId
      || b5Budget.groupId !== fileSupplement.groupId || b5Budget.caseStartedAt !== fileSupplement.caseStartedAt
      || b5Budget.expiresAt !== fileSupplement.expiresAt)) {
    throw new Error('b5BudgetGrant must match the file supplement run, owner, group and case window')
  }
  if (b5Budget !== undefined && Date.parse(b5Budget.expiresAt) !== Date.parse(B5_FILE_SUPPLEMENT_EXPIRES_AT)) {
    throw new Error('b5BudgetGrant expiresAt must equal the run expiry')
  }
  if (fileSupplement !== undefined && fileSupplement.priorAttempts !== 4) throw new Error('B5 file supplement requires the historical four-attempt boundary')
  return {
    ...(requireB5FileSupplement ? { requireB5FileSupplement: true } : {}),
    ...(fileSupplement === undefined ? {} : { b5FileSupplement: fileSupplement }),
    ...(b5Budget === undefined ? {} : { b5BudgetGrant: b5Budget }),
    ...(textGrant === undefined ? {} : { round2TextGrant: textGrant }),
    ...(b6CaseGrant === undefined ? {} : { b6CaseGrant }),
  }
}

/** Programmatic B6 isolation seam forwarded by the composition root / test fixtures. */
export interface B6IsolationOptions {
  readonly grant: B6ActionGrant
  readonly now: () => number
  readonly real?: boolean
  readonly openModelRound?: boolean
  readonly modelBudget?: B6ModelBudget
}

export interface M34InboundProbe {
  readonly bot_id: number
  readonly actor_id: string
  readonly conversation_id: string
  readonly text: string
  readonly nowMs: number
}

export interface M34ArtifactInfo {
  readonly ticketId: string
  readonly manifestId: string
  readonly manifestRevision: number
  readonly filename: string
  readonly bytes: number
  readonly packageSha256: string
}

export interface M34AcceptancePort {
  active(): boolean
  gates(report: (message: string) => void): M34Gates
  inboundView(probe: M34InboundProbe): boolean
  claimInbound(eventKey: string): { ok: true } | { ok: false; code: string }
  claimTicket(ticketId: string): boolean
  bindArtifact(intentId: string, info: M34ArtifactInfo, channel: OutboundMessage['channel']): boolean
}

export interface TextBudgetAcceptancePort {
  /** True when a B4/B5/Round-2 text grant or durable text-budget marker is armed. */
  active(): boolean
}

export interface FileGateAcceptance {
  readonly strict: boolean
  readonly requireSupplement?: boolean
  readonly supplement?: B5FileSupplement
}

export interface FileAcceptancePort {
  strict(): boolean
  gateMode(): FileGateAcceptance
  profile(): { readonly strict: boolean; readonly maxBytes: number; readonly allowsZip: boolean; readonly b5Strict: boolean }
}

export interface B6AcceptancePort {
  enabled(): boolean
  allowModelRound(): boolean
  claimEvent(event: EnvironmentEvent): B6ActionClaim
  bindTicket(eventId: string, ticketId: string): { ok: true } | { ok: false; code: string }
  registerSession(sessionId: string, input: { purpose?: string; taskRef?: string }): void
  brainModelRoute(role: 'brain' | 'dialogue' | 'worker'): { provider: string; model: string; maxTokens: number } | undefined
  now(): (() => number) | undefined
}

export interface TestDirectoryAcceptancePort {
  /** Whether the historical test-directory intake seam is installed at all (false only for an explicitly off adapter). */
  available(): boolean
  matchesSource(source: string | undefined): boolean
  isEnvironmentOrigin(origin: { source?: string; human?: boolean } | undefined): boolean
}

/** The Outbox's view of the same acceptance boundary. */
export interface OutboxAcceptancePort {
  readonly m34Gate?: M34OutboxGate
  readonly artifactGate?: M34OutboxGate
  readonly reserveTextAttempt?: (receipt: OutboundMessage) => { ok: true } | { ok: false; code: string }
  readonly requireDurableDelivery: boolean
  readonly verifyStagedBinding: boolean
}

/** Unified, explicit boundary for every historical acceptance hook. */
export interface AcceptanceAdapter {
  /** True when a legacy acceptance family (M34/B4/B5/B6/Round-2) is wired; the no-op default is false. */
  readonly enabled: boolean
  readonly m34: M34AcceptancePort
  readonly text: TextBudgetAcceptancePort
  readonly files: FileAcceptancePort
  readonly b6: B6AcceptancePort
  readonly testDirectory: TestDirectoryAcceptancePort
  outbox(context: { fileGate: MyFishFileGate }): OutboxAcceptancePort
}

const passThroughEffectGate = { active: () => false, allow: () => true }
const passThroughOutboxGate: M34OutboxGate = { verifyIntent: () => ({ ok: true }), close: () => {} }

function noopM34(): M34AcceptancePort {
  return {
    active: () => false,
    gates: () => ({ effectGate: passThroughEffectGate, outboxGate: passThroughOutboxGate, holdEvaluateDue: () => false }),
    inboundView: () => false,
    claimInbound: () => ({ ok: false, code: 'M34_NO_PERMIT' }),
    claimTicket: () => false,
    bindArtifact: () => false,
  }
}

function noopText(): TextBudgetAcceptancePort {
  return { active: () => false }
}

function noopFiles(): FileAcceptancePort {
  return {
    strict: () => false,
    gateMode: () => ({ strict: false }),
    profile: () => ({ strict: false, maxBytes: MYFISH_FILE_REGULAR_MAX_BYTES, allowsZip: true, b5Strict: false }),
  }
}

function noopB6(): B6AcceptancePort {
  return {
    enabled: () => false,
    allowModelRound: () => true,
    claimEvent: () => ({ ok: true, created: true }),
    bindTicket: () => ({ ok: true }),
    registerSession: () => {},
    brainModelRoute: () => undefined,
    now: () => undefined,
  }
}

function noopOutbox(context: { fileGate: MyFishFileGate }): OutboxAcceptancePort {
  return {
    artifactGate: { verifyIntent: (intentId, receipt) => context.fileGate.verifyIntent(intentId, receipt), close: () => {} },
    requireDurableDelivery: false,
    verifyStagedBinding: true,
  }
}

/** Explicit default: every historical acceptance hook is disabled and formal paths see ordinary behavior. */
export const NOOP_ACCEPTANCE_ADAPTER: AcceptanceAdapter = Object.freeze({
  enabled: false,
  m34: noopM34(),
  text: noopText(),
  files: noopFiles(),
  b6: noopB6(),
  testDirectory: {
    available: () => false,
    matchesSource: () => false,
    isEnvironmentOrigin: () => false,
  },
  outbox: noopOutbox,
})

function testDirectoryPort(): TestDirectoryAcceptancePort {
  return {
    available: () => true,
    matchesSource: source => source === MYFISH_TEST_DIRECTORY,
    isEnvironmentOrigin: origin => origin?.source === MYFISH_TEST_DIRECTORY && origin.human === false,
  }
}

function isLegacyB6GrantTicket(store: Pick<Store, 'get'>, ticketId: string): boolean {
  const state = store.get('myfish.b6-action-text-budget') as { ticketId?: unknown } | undefined
  return typeof state === 'object' && state !== null && state.ticketId === ticketId
}

export interface LegacyAcceptanceOptions {
  readonly store: Store
  readonly config?: AcceptanceMachineConfig
  readonly b6Isolation?: B6IsolationOptions
  /** Logger used by the M34 gate factory; defaults to a no-op. */
  readonly report?: (error: unknown) => void
  readonly b6OwnerAuthority?: () => B6ActionOwnerAuthority
  readonly managementOwnerId?: () => string
}

/**
 * The compatibility adapter: it exposes the historical acceptance behavior through the unified port. Its ports stay
 * inert unless an existing explicit switch or durable acceptance record is present.
 */
export function createLegacyAcceptanceAdapter(options: LegacyAcceptanceOptions): AcceptanceAdapter {
  const { store } = options
  const config = options.config ?? {}
  const b6Isolation = options.b6Isolation
  const report: (error: unknown) => void = options.report ?? (() => {})
  const authority = options.b6OwnerAuthority ?? ((): B6ActionOwnerAuthority => ({
    currentOwnerId: () => '', isOwnerAdmitted: () => false,
  }))
  const ownerId = options.managementOwnerId ?? (() => '')
  const b6Enabled = b6Isolation !== undefined
  let gates: M34Gates | undefined
  const m34Gates = (): M34Gates => gates ??= createM34Gates(store, message => report(message))
  const textActive = (): boolean =>
    config.b5BudgetGrant !== undefined || config.round2TextGrant !== undefined || hasRound2TextBudgetMarker(store)
  const filesStrict = (): boolean =>
    config.requireB5FileSupplement === true || config.b5FileSupplement !== undefined || hasB5FileSupplementMarker(store)

  const m34: M34AcceptancePort = {
    active: () => m34PermitActive(store),
    gates: () => m34Gates(),
    inboundView: probe => m34InboundView(parseM34RunPermit(store.get(KV.m34.permit)), probe).ok,
    claimInbound: eventKey => claimM34RunPermit(store, eventKey),
    claimTicket: ticketId => {
      const permit = parseM34RunPermit(store.get(KV.m34.permit))
      if (permit === undefined || permit.status !== 'claimed' || permit.trigger_ref === undefined) return false
      return bindM34Ticket(store, permit.trigger_ref, ticketId)
    },
    bindArtifact: (intentId, info, channel) => {
      const permit = parseM34RunPermit(store.get(KV.m34.permit))
      if (permit === undefined || permit.status !== 'claimed' || permit.ticket_ref !== info.ticketId) return false
      const mime = store.get(KV.artifacts.package(info.manifestId))?.mime ?? ''
      return bindM34Artifact(store, {
        intent_id: intentId, manifest_id: info.manifestId, manifest_revision: info.manifestRevision,
        package_sha256: info.packageSha256, bytes: info.bytes, mime, filename: info.filename, delivery_key: intentId,
        target_digest: deliveryTargetDigest(channel),
      })
    },
  }

  const text: TextBudgetAcceptancePort = { active: textActive }

  const files: FileAcceptancePort = {
    strict: filesStrict,
    gateMode: () => ({
      strict: filesStrict(),
      ...(config.requireB5FileSupplement === true ? { requireSupplement: true } : {}),
      ...(config.b5FileSupplement === undefined ? {} : { supplement: config.b5FileSupplement }),
    }),
    profile: () => {
      const strict = filesStrict()
      return {
        strict,
        maxBytes: strict ? MYFISH_FILE_MAX_BYTES : MYFISH_FILE_REGULAR_MAX_BYTES,
        allowsZip: !strict,
        b5Strict: strict,
      }
    },
  }

  const b6: B6AcceptancePort = {
    enabled: () => b6Enabled,
    allowModelRound: () => !b6Enabled || b6Isolation?.openModelRound === true,
    claimEvent: event => {
      if (b6Isolation === undefined) return { ok: true, created: true }
      return claimB6ActionEvent(store, b6Isolation.grant, event, authority(), b6Isolation.now)
    },
    bindTicket: (eventId, ticketId) => {
      if (b6Isolation === undefined) return { ok: true }
      return bindB6ActionTicket(store, b6Isolation.grant, eventId, ticketId, authority(), b6Isolation.now)
    },
    registerSession: (sessionId, input) => {
      if (b6Isolation?.real !== true || input.purpose !== 'task-execution' || input.taskRef === undefined) return
      if (!isLegacyB6GrantTicket(store, input.taskRef)) return
      b6Isolation.modelBudget?.registerSession(sessionId)
    },
    brainModelRoute: role => b6Isolation?.real === true && role === 'brain'
      ? { provider: 'pinaic', model: 'gpt-6-luna', maxTokens: 800 } : undefined,
    now: () => b6Isolation?.now,
  }

  return {
    enabled: true,
    m34,
    text,
    files,
    b6,
    testDirectory: testDirectoryPort(),
    outbox: ({ fileGate }) => {
      const currentGates = m34Gates()
      const artifactGate: M34OutboxGate = b6Enabled
        ? { verifyIntent: () => ({ ok: false, code: 'B6_ISOLATION_FILES_DENIED' }), close: () => {} }
        : {
            verifyIntent: (intentId, receipt) => {
              if (!m34PermitActive(store)) return fileGate.verifyIntent(intentId, receipt)
              if (filesStrict()) return { ok: false, code: 'B5_FILE_SUPPLEMENT_M34_CONFLICT' }
              return currentGates.outboxGate.verifyIntent(intentId, receipt)
            },
            close: (reason, detail) => { if (!filesStrict()) currentGates.outboxGate.close(reason, detail) },
          }
      const reservation = b6Isolation !== undefined
        ? createB6ActionTextReservation(store, b6Isolation.grant, authority(), b6Isolation.now)
        : textActive()
          ? createRound2TextReservation(store, config.b5BudgetGrant ?? config.round2TextGrant, ownerId)
          : undefined
      return {
        artifactGate,
        m34Gate: currentGates.outboxGate,
        ...(reservation === undefined ? {} : { reserveTextAttempt: reservation }),
        requireDurableDelivery: b6Enabled,
        verifyStagedBinding: true,
      }
    },
  }
}

export interface AcceptanceResolutionOptions extends LegacyAcceptanceOptions {
  /** Explicit override; when present it is used verbatim (NOOP disables even persisted legacy state). */
  readonly override?: AcceptanceAdapter
}

/**
 * Resolve the runtime adapter: an explicit override wins (pass `NOOP_ACCEPTANCE_ADAPTER` for hard isolation); otherwise
 * use the compatibility adapter whose every historical hook stays inert without an existing explicit switch or durable
 * acceptance record. The boundary never enables an acceptance path by itself.
 */
export function resolveAcceptanceAdapter(options: AcceptanceResolutionOptions): AcceptanceAdapter {
  return options.override ?? createLegacyAcceptanceAdapter(options)
}
