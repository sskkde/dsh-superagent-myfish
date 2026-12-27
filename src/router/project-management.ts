/** Authenticated owner-private project creation: independent one-time approval codes, never model traffic or a second ledger. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { KV } from '../kv.ts'
import { UserError } from '../core/index.ts'
import { canonicalProjectsRoot, projectsRootRevision } from '../app/local-projects.ts'
import type { ChannelRef, ExecutionBackend } from '../core/index.ts'
import type { Outbox } from '../core/ports.ts'
import type { Store } from '../app/store.ts'

export interface ProjectPendingTask {
  triggerId: string
  title: string
  scope: string
  worktreeName?: string
  note?: string
  policyEpoch: number
  sessionGeneration: number
  logicalSessionId: string
  /** Worker capability bundles requested with the original `request_project` decision; absent on legacy records. */
  toolBundles?: readonly string[]
}

export interface ProjectApprovalRecord {
  id: string
  codeHash: string
  owner: string
  conversation: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
  revokedAt: string | null
  burnedAt?: string
  failure?: string
  project: string
  projectsRoot: string
  targetDirectory: string
  projectsRootRevision: string
  pendingTask: ProjectPendingTask
}

export type ProjectManagementResult =
  | { kind: 'receipt'; command_id: string; result: Record<string, unknown> }
  | { kind: 'refused'; code: string }

export interface ProjectManagementIntake {
  handle(input: { text: string; actorId: string; channel: 'private' | 'group'; conversationId: string; ownerIds: readonly string[]; human: boolean; sourceEventRef: string; at: string }): Promise<ProjectManagementResult | undefined>
}

export type ProjectDispatchResult =
  | { ok: true; ticketId: string }
  | { ok: false; stage: 'create' | 'register' | 'dispatch'; code: string }

export interface ProjectManagementDeps {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic' | 'settings' | 'triggers'>
  outbox: Pick<Outbox, 'send'>
  managementOwnerId: () => string
  deploymentMode: () => ExecutionBackend
  processingPaused: () => boolean
  policyEpoch: (scope: string) => number
  sessionGeneration: (logicalSessionId: string) => number
  createAndDispatch: (record: ProjectApprovalRecord, commandId: string) => Promise<ProjectDispatchResult>
  now?: () => string
}

export interface ProjectIssueDeps {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic'>
  outbox: Pick<Outbox, 'send'>
  now?: () => string
}

export interface IssueProjectApprovalInput {
  owner: string
  conversation: string
  project: string
  projectsRoot: string
  targetDirectory: string
  projectsRootRevision: string
  pendingTask: ProjectPendingTask
}

export type IssueProjectApprovalResult = { ok: true; record: ProjectApprovalRecord } | { ok: false; code: string }

export interface ProjectDispatchDeps {
  registerManagedProject: (project: string, expectedDirectory: string, approvalRef: string) => Promise<void> | void
  dispatchApprovedProjectTask: (record: ProjectApprovalRecord) => { ok: true; ticketId: string } | { ok: false; code: string }
}

const TTL_MS = 5 * 60 * 1000
const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex')
const partsOf = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean)

/** Create one project-approval record and send its one-time code through the unique Outbox. */
export function issueProjectApproval(deps: ProjectIssueDeps, input: IssueProjectApprovalInput): IssueProjectApprovalResult {
  const at = deps.now?.() ?? new Date().toISOString()
  const prior = deps.store.get(KV.projectApproval.byTrigger(input.pendingTask.triggerId))
  if (prior !== undefined) {
    const existing = deps.store.get(KV.projectApproval.request(prior.codeHash))
    if (existing !== undefined && existing.consumedAt === null && existing.revokedAt === null && Date.parse(existing.expiresAt) > Date.parse(at)) {
      return { ok: false, code: 'PROJECT_APPROVAL_PENDING' }
    }
  }
  let code = ''
  let codeHash = ''
  do {
    code = randomBytes(18).toString('base64url')
    codeHash = hashOf(code)
  } while (deps.store.get(KV.projectApproval.request(codeHash)) !== undefined)
  const record: ProjectApprovalRecord = {
    id: randomUUID(), codeHash, owner: input.owner, conversation: input.conversation,
    createdAt: at, expiresAt: new Date(Date.parse(at) + TTL_MS).toISOString(), consumedAt: null, revokedAt: null,
    project: input.project, projectsRoot: input.projectsRoot, targetDirectory: input.targetDirectory,
    projectsRootRevision: input.projectsRootRevision, pendingTask: input.pendingTask,
  }
  deps.store.atomic(() => {
    deps.store.set(KV.projectApproval.request(codeHash), record)
    deps.store.set(KV.projectApproval.byTrigger(input.pendingTask.triggerId), { codeHash, id: record.id, at })
  })
  const channel: ChannelRef = { source: 'qq', thread: input.conversation, address: { conversation_id: input.conversation, kind: 'private' } }
  deps.outbox.send({
    id: `project-code-${record.id}`,
    channel,
    kind: 'notice',
    text: `Project approval code: ${code}\nProject: ${input.project}\nDirectory: ${input.targetDirectory}\nTask: ${input.pendingTask.title}\nExpires: ${record.expiresAt}\nConfirm: project code ${code}\nCancel: project cancel ${code}`,
  })
  return { ok: true, record }
}

/** Build the only path that creates a managed project directory and registers it: exclusive mkdir, realpath containment, append-only registration. */
export function createManagedProjectDispatch(deps: ProjectDispatchDeps): (record: ProjectApprovalRecord, commandId: string) => Promise<ProjectDispatchResult> {
  return async (record, _commandId) => {
    try {
      mkdirSync(record.targetDirectory, { recursive: false })
    } catch (error) {
      return { ok: false, stage: 'create', code: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'PROJECT_TARGET_EXISTS' : 'PROJECT_CREATE_FAILED' }
    }
    let directory = ''
    try {
      const root = canonicalProjectsRoot(record.projectsRoot)
      directory = realpathSync(record.targetDirectory)
      if (dirname(directory) !== root) return { ok: false, stage: 'register', code: 'PROJECT_TARGET_ESCAPED' }
    } catch {
      return { ok: false, stage: 'register', code: 'PROJECT_TARGET_UNAVAILABLE' }
    }
    try {
      await deps.registerManagedProject(record.project, directory, record.id)
    } catch (error) {
      return { ok: false, stage: 'register', code: error instanceof UserError ? error.code : 'PROJECT_REGISTER_FAILED' }
    }
    try {
      const dispatched = deps.dispatchApprovedProjectTask(record)
      return dispatched.ok ? { ok: true, ticketId: dispatched.ticketId } : { ok: false, stage: 'dispatch', code: dispatched.code }
    } catch {
      return { ok: false, stage: 'dispatch', code: 'PROJECT_DISPATCH_FAILED' }
    }
  }
}

/** Creates the owner-private project intake; non-owner/group/synthetic/ordinary messages return undefined. */
export function createProjectManagementIntake(deps: ProjectManagementDeps): ProjectManagementIntake {
  const now = deps.now ?? (() => new Date().toISOString())
  const refused = (code: string): ProjectManagementResult => ({ kind: 'refused', code })
  const receipt = (commandId: string, result: Record<string, unknown>): ProjectManagementResult => ({ kind: 'receipt', command_id: commandId, result })
  const channelOf = (conversation: string): ChannelRef => ({ source: 'qq', thread: conversation, address: { conversation_id: conversation, kind: 'private' } })
  const notify = (record: ProjectApprovalRecord, id: string, text: string): void => {
    deps.outbox.send({ id, channel: channelOf(record.conversation), kind: 'notice', text })
  }
  const pending = (codeHash: string, owner: string, conversation: string): ProjectApprovalRecord | string => {
    const record = deps.store.get(KV.projectApproval.request(codeHash))
    if (record === undefined || record.owner !== owner || record.conversation !== conversation) return 'PROJECT_CODE_UNKNOWN'
    if (record.consumedAt !== null) return 'PROJECT_CODE_CONSUMED'
    if (record.revokedAt !== null) return 'PROJECT_CODE_REVOKED'
    return record
  }

  async function consume(input: { code: string; owner: string; conversation: string; commandId: string }): Promise<ProjectManagementResult> {
    const codeHash = hashOf(input.code)
    const found = pending(codeHash, input.owner, input.conversation)
    if (typeof found === 'string') return refused(found)
    const record = found
    if (Date.parse(record.expiresAt) <= Date.parse(now())) return refused('PROJECT_CODE_EXPIRED')
    if (deps.deploymentMode() !== 'local') return refused('PROJECT_MODE_CHANGED')
    if (deps.processingPaused()) return refused('PROJECT_PROCESSING_PAUSED')
    const settings = deps.store.settings()
    if (settings.executor.projectsRoot === '') return refused('PROJECT_PROJECTS_ROOT_UNAVAILABLE')
    let root = ''
    try { root = canonicalProjectsRoot(settings.executor.projectsRoot) } catch { return refused('PROJECT_PROJECTS_ROOT_UNAVAILABLE') }
    if (root !== record.projectsRoot || projectsRootRevision(root) !== record.projectsRootRevision) return refused('PROJECT_PROJECTS_ROOT_CHANGED')
    if (deps.policyEpoch(`qq:private:${input.conversation}`) !== record.pendingTask.policyEpoch) return refused('PROJECT_SESSION_CHANGED')
    if (deps.sessionGeneration(record.pendingTask.logicalSessionId) !== record.pendingTask.sessionGeneration) return refused('PROJECT_SESSION_CHANGED')
    if (deps.store.triggers.get(record.pendingTask.triggerId) === undefined) return refused('PROJECT_TRIGGER_MISSING')
    if (settings.executor.localProjects[record.project] !== undefined) return refused('PROJECT_ALREADY_REGISTERED')
    if (record.targetDirectory !== join(root, record.project)) return refused('PROJECT_TARGET_CHANGED')
    try {
      lstatSync(record.targetDirectory)
      return refused('PROJECT_TARGET_EXISTS')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return refused('PROJECT_TARGET_UNAVAILABLE')
    }
    const consumedAt = now()
    const consumed = deps.store.atomic(() => {
      const current = deps.store.get(KV.projectApproval.request(codeHash))
      if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return false
      deps.store.set(KV.projectApproval.request(codeHash), { ...current, consumedAt })
      return true
    })
    if (!consumed) return refused('PROJECT_CODE_CONSUMED')
    const dispatched = await deps.createAndDispatch(record, input.commandId)
    if (!dispatched.ok) {
      const failure = `${dispatched.stage}:${dispatched.code}`
      deps.store.set(KV.projectApproval.request(codeHash), { ...record, consumedAt, burnedAt: now(), failure })
      notify(record, `project-failed-${record.id}`,
        `Project '${record.project}' could not be completed: ${dispatched.stage} failed with ${dispatched.code}. This request cannot be replayed.`)
      return receipt(input.commandId, { ok: false, code: dispatched.code, stage: dispatched.stage, burned: true })
    }
    notify(record, `project-done-${record.id}`,
      `Project '${record.project}' has been created and registered; ticket ${dispatched.ticketId} was created and dispatched to the Worker.`)
    return receipt(input.commandId, { ok: true, project: record.project, ticket_id: dispatched.ticketId })
  }

  return {
    async handle(input) {
      const manager = deps.managementOwnerId().trim()
      if (input.channel !== 'private' || input.human !== true || manager === '' || input.actorId !== manager) return undefined
      const parts = partsOf(input.text)
      if (parts[0] !== 'project') return undefined
      if (parts.length === 3 && parts[1] === 'code') {
        return consume({ code: parts[2]!, owner: manager, conversation: input.conversationId, commandId: input.sourceEventRef })
      }
      if (parts.length === 3 && parts[1] === 'cancel') {
        const codeHash = hashOf(parts[2]!)
        const found = pending(codeHash, manager, input.conversationId)
        if (typeof found === 'string') return refused(found)
        const record = found
        const revokedAt = now()
        const revoked = deps.store.atomic(() => {
          const current = deps.store.get(KV.projectApproval.request(codeHash))
          if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return false
          deps.store.set(KV.projectApproval.request(codeHash), { ...current, revokedAt })
          return true
        })
        if (!revoked) return refused('PROJECT_CODE_CONSUMED')
        notify(record, `project-cancelled-${record.id}`, `Project '${record.project}' request cancelled.`)
        return receipt(input.sourceEventRef, { ok: true, project: record.project, cancelled: true })
      }
      return refused('PROJECT_INVALID_COMMAND')
    },
  }
}
