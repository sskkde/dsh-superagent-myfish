/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { isRequestedMarkdownFilename, MAX_REQUESTED_MARKDOWN_BYTES } from './document-filename.ts'
import { latestAssignment, liveTicket, runningAssignment } from './model.ts'
import type { Assignment, ExecutionRef, ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
    state: ReportState
    summary: string
    /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
    question?: string | null
    /** The person's message whose request raised the question; routes the question to the channel where it was written. */
    askedBy?: string
    /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
    answers?: string
    /**
     * The executor's own report revision (R3 §3.2): strictly increasing within the Assignment. The first report may omit
     * it (recorded as 1); a later one must be greater than the recorded revision, or the report is refused.
     */
    reportRevision?: number
    /** The input watermark the report was written against: an Input id of this ticket, so a report against inputs the owner never received is refused. */
    inputWatermark?: string
    /**
     * The bounded document body the executor submits with its report (R3 §3.2): at most 262144 UTF-8 bytes, never
     * silently truncated. The ArtifactPort seals it mechanically after the report commits; the body itself is never a
     * model-visible chat payload.
     */
    documentBody?: string
    /** The document kind; defaults to `result` when a body is submitted with a `ready` report and `status_only` otherwise. */
    documentKind?: 'result' | 'status_only'
    /** A safe, explicitly requested filename for a standalone Markdown package. */
    packageFilename?: string
    /** The controlled artifacts this report registers, resolved and sealed by the publisher from the ticket workspace. */
    artifacts?: { relative_name: string; mime: string }[]
    /** Effects the executor could not verify (R3 §3.1): a handoff carries them as facts; no owner may redo them blindly. */
    unresolvedEffectIds?: string[]
    /**
     * A7: the same effects in binding form — exact `{tool, argsDigest}` pairs. A later owner's matching tool call is
     * refused by the guard BEFORE any dispatch; the binding's own owner may still verify its own call.
     */
    unresolvedEffectBindings?: { tool: string; argsDigest: string }[]
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
    constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

    /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
    started(ticketId: string, assignmentId: string): void {
        const ticket = this.require(ticketId)
        const assignment = ticket.assignments.find(item => item.id === assignmentId)
        if (!assignment || assignment.state === 'ended') return
        assignment.state = 'running'; assignment.startedAt ??= this.now()
        ticket.updatedAt = this.now()
        this.repo.tickets.save(ticket)
        if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
        this.emit('assignment.started', { ticketId, assignmentId })
    }
    /**
     * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
     * longer running. Its worker reads each once its Session takes it into a step (see `read`).
     */
    delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
        const ticket = this.running(ticketId, assignmentId)
        if (!ticket) return
        ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
        runningAssignment(ticket)!.deliveredAt = ticket.updatedAt
        for (const input of ticket.inputs) {
            if (!inputIds.includes(input.id)) continue
            if (input.kind === 'trigger') { input.readAt ??= null; input.deliveredTo = assignmentId }
            else if (input.kind === 'text' || input.kind === 'note') input.deliveredTo = assignmentId
        }
        delete ticket.delivery
        this.repo.tickets.save(ticket)
    }
    /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
    read(ticketId: string, inputIds: string[]): void {
        const ticket = this.require(ticketId)
        if (!liveTicket(ticket)) return
        for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
        this.repo.tickets.save(ticket)
    }
    /** Bumps the ticket's ledger revision: every ledger-level mutation moves the task rounds' policy epoch (R3 §3.2). */
    private bumpLedger(ticket: Ticket): void { ticket.ledgerRevision = (ticket.ledgerRevision ?? 0) + 1 }
    /**
     * Atomically reserve one real dispatch of the ticket's durable task budget (R3 §3.1): two concurrent dispatches
     * competing for the last slot let exactly one through, because the check and the increment share the caller's
     * transaction. A refused or aborted dispatch reserves too.
     */
    reserveDispatch(ref: ExecutionRef, maxDispatches: number, maxToolMs: number): void {
        const { ticket } = this.requireCurrent(ref)
        const budget = ticket.taskBudget ?? { dispatches: 0, toolMs: 0 }
        if (budget.dispatches >= maxDispatches) throw new Error('DISPATCH_BUDGET_EXCEEDED')
        if (budget.toolMs >= maxToolMs) throw new Error('TIME_BUDGET_EXCEEDED')
        ticket.taskBudget = { ...budget, dispatches: budget.dispatches + 1 }
        this.bumpLedger(ticket)
        this.repo.tickets.save(ticket)
    }
    /** Record the measured execution time of one real dispatch against the ticket's durable budget (R3 §3.1). */
    recordDispatch(ref: ExecutionRef, toolMs: number): void {
        const { ticket } = this.requireCurrent(ref)
        const budget = ticket.taskBudget ?? { dispatches: 0, toolMs: 0 }
        if (!Number.isFinite(toolMs) || toolMs < 0) throw new Error('INVALID_TOOL_MS')
        ticket.taskBudget = { ...budget, toolMs: budget.toolMs + toolMs }
        this.repo.tickets.save(ticket)
    }
    /** Record model tokens the provider actually reported (R3 §3.1); unknown usage is absent, never 0. */
    recordTokens(ref: ExecutionRef, tokens: number): void {
        if (!Number.isSafeInteger(tokens) || tokens <= 0) return
        const { ticket } = this.requireCurrent(ref)
        const budget = ticket.taskBudget ?? { dispatches: 0, toolMs: 0 }
        ticket.taskBudget = { ...budget, tokens: (budget.tokens ?? 0) + tokens }
        this.repo.tickets.save(ticket)
    }
    turnEnded(ticketId: string, assignmentId: string): void {
        const ticket = this.running(ticketId, assignmentId)
        if (!ticket) return
        runningAssignment(ticket)!.idleAt = this.now()
        this.repo.tickets.save(ticket)
    }
    deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
        const ticket = this.running(ticketId, assignmentId)
        if (!ticket) return
        ticket.delivery = { error: error.slice(0, 300), at: this.now() }
        this.repo.tickets.save(ticket)
    }
    /**
     * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
     * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
     * session and flushes any waiting undelivered inputs.
     */
    interrupted(ticketId: string, assignmentId: string): void {
        const ticket = this.running(ticketId, assignmentId)
        const running = ticket && runningAssignment(ticket)
        if (!ticket || !running) return
        // R3 §3.1: a direct owner is recovered by the Router re-opening its task-execution round, never by a worker restart.
        if (running.mode === 'direct') return
        const report = running.report
        const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
        const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy
        if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
        else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
    }
    /**
     * The open ticket and Assignment a trusted ExecutionRef names, or a UserError: unknown ticket, ended ticket, stale
     * epoch, a different Assignment, a superseded owner or an ended Assignment. Every model-originated mutation validates
     * this at its transaction entry (R1 §7.2).
     */
    requireCurrent(ref: ExecutionRef): { ticket: Ticket; assignment: Assignment } {
        if (typeof ref?.ticketId !== 'string' || typeof ref?.assignmentId !== 'string' || !Number.isSafeInteger(ref?.ownerEpoch)) {
            throw new UserError('unknownAssignment')
        }
        const ticket = this.require(ref.ticketId)
        if (!liveTicket(ticket)) throw new UserError('ticketEnded')
        const cited = ticket.assignments[ref.ownerEpoch - 1]
        if (cited === undefined) throw new UserError('unknownAssignment')
        if (cited.id !== ref.assignmentId) throw new UserError('assignmentEnded')
        const current = runningAssignment(ticket) ?? latestAssignment(ticket)
        if (current === undefined || current.id !== cited.id) throw new UserError('assignmentEnded')
        if (cited.state === 'ended') throw new UserError('assignmentEnded')
        return { ticket, assignment: cited }
    }
    /**
     * Records a worker status report on the current Assignment of an open ticket, under the ExecutionRef the worker cites.
     * The ref binds ticket + Assignment + owner epoch (R1 §7.2): a report from a superseded Assignment, a stale epoch, a
     * different ticket or an ended assignment is refused before any state is written, so a late report cannot rewrite the
     * current owner's progress or attention.
     * @throws UserError for an unknown ticket, a non-current or ended assignment, a stale epoch, an ended ticket, a question
     * combined with a ready result or answer, or a question/answer referencing a non-human or unreached trigger.
     */
    report(ref: ExecutionRef, report: WorkerReport): Ticket {
        const { ticket, assignment: cited } = this.requireCurrent(ref)
        if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
        if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
        const person = (id: string, channel: boolean) => {
            const trigger = this.repo.triggers.get(id)
            return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
        }
        if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
        if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
        const assignment = cited
        const at = this.now()
        const previous = ticket.attention
        const ask = (question: string) => ({ id: key('attention', ticket.id, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
        const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous
        const attention = report.question === null || report.state === 'ready' ? undefined : asked
        if (attention) ticket.attention = attention
        else delete ticket.attention
        // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
        if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
        // R3 §3.2: the report's revision is strictly increasing within the Assignment, and its input watermark must name an
        // Input this ticket actually holds — a report written against inputs the owner never received is refused.
        const revision = report.reportRevision ?? (assignment.report?.revision ?? 0) + 1
        if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('INVALID_REPORT_REVISION')
        if (assignment.report?.revision !== undefined && revision <= assignment.report.revision) throw new Error('REPORT_REVISION_NOT_INCREASING')
        if (report.inputWatermark !== undefined && !ticket.inputs.some(input => input.id === report.inputWatermark)) {
            throw new Error('UNKNOWN_INPUT_WATERMARK')
        }
        // Unresolved effects are durable at the report level, so a progress report without a document still carries them
        // across a handoff or restart (R3 §3.1): they are facts to verify, never a re-run authorization. A7: their binding
        // form is validated here — a well-formed `{tool, argsDigest}` pair only, deduplicated.
        const unresolvedEffects = report.unresolvedEffectIds === undefined ? undefined : [...new Set(report.unresolvedEffectIds.filter(id => typeof id === 'string' && id !== ''))]
        let document: NonNullable<Assignment['report']>['document'] | undefined
        if (report.packageFilename !== undefined && report.documentBody === undefined) throw new Error('DOCUMENT_FILENAME_REQUIRES_DOCUMENT')
        if (report.documentBody !== undefined) {
            if (Buffer.byteLength(report.documentBody, 'utf8') > 262144) throw new Error('DOCUMENT_TOO_LARGE')
            if (report.documentBody.trim() === '') throw new Error('DOCUMENT_EMPTY')
            const kind = report.documentKind ?? (report.state === 'ready' ? 'result' : 'status_only')
            if (kind === 'result' && report.state !== 'ready') throw new Error('RESULT_DOCUMENT_REQUIRES_READY')
            if (report.packageFilename !== undefined) {
                if (!isRequestedMarkdownFilename(report.packageFilename)) throw new Error('INVALID_DOCUMENT_FILENAME')
                if (kind !== 'result' || report.state !== 'ready' || (report.artifacts?.length ?? 0) > 0) {
                    throw new Error('DOCUMENT_FILENAME_REQUIRES_STANDALONE_RESULT')
                }
                if (Buffer.byteLength(report.documentBody, 'utf8') > MAX_REQUESTED_MARKDOWN_BYTES) throw new Error('NAMED_MARKDOWN_TOO_LARGE')
            }
            const names = new Set<string>()
            const artifacts = (report.artifacts ?? []).map(artifact => {
                if (typeof artifact?.relative_name !== 'string' || artifact.relative_name.trim() === '' || typeof artifact.mime !== 'string'
                    || artifact.mime.trim() === '' || names.has(artifact.relative_name) || names.size >= 32) throw new Error('INVALID_ARTIFACT_ENTRY')
                names.add(artifact.relative_name)
                return { relative_name: artifact.relative_name, mime: artifact.mime }
            })
            document = {
                kind, body: report.documentBody, artifacts,
                ...(report.packageFilename !== undefined ? { packageFilename: report.packageFilename } : {}),
                // A8: the TaskDocument DTO fields knowable at report time — a stable id, the finite outcome word, the origin
                // lineage, and the report's own unresolved-effect facts (artifact_ids are assigned at sealing time).
                document_id: key('document', ticket.id, assignment.id, String(revision)),
                execution_outcome: report.state, source_refs: [{ id: ticket.origin.triggerId, generation: 1 }],
                ...(unresolvedEffects?.length ? { unresolved_effect_ids: unresolvedEffects } : {})
            }
        }
        // A7: the unresolved effects' binding form is validated here — a well-formed `{tool, argsDigest}` pair only, deduplicated.
        const seenBindings = new Set<string>()
        const unresolvedBindings = report.unresolvedEffectBindings?.filter(binding => {
            if (typeof binding?.tool !== 'string' || binding.tool.trim() === '' || binding.tool.length > 100
                || typeof binding?.argsDigest !== 'string' || !/^[0-9a-f]{8,128}$/.test(binding.argsDigest)) return false
            const identity = `${binding.tool}:${binding.argsDigest}`
            if (seenBindings.has(identity)) return false
            seenBindings.add(identity)
            return true
        })
        assignment.report = {
            state: report.state, summary: report.summary, at, revision,
            ...(report.inputWatermark !== undefined ? { watermark: report.inputWatermark } : {}),
            ...(unresolvedEffects?.length ? { unresolvedEffects } : {}),
            ...(unresolvedBindings?.length ? { unresolvedBindings } : {}), ...(document ? { document } : {})
        }
        ticket.updatedAt = at
        this.bumpLedger(ticket)
        if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
        if (report.answers) this.takeUp(ticket.id, report.answers)
        if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
        this.repo.tickets.save(ticket)
        this.emit('assignment.reported', {
            ticketId: ticket.id, assignmentId: assignment.id, state: report.state,
            hasDocument: document !== undefined, ...(document ? { documentKind: document.kind } : {})
        })
        // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
        const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
        // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
        const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
        if (outcome) this.tickets.end(ticket.id, 'executor', outcome, at)
        // D5 (#47): a local-backend delegated Worker reporting `failed` ends the ticket automatically as `failed`, so the
        // failed work never stays `running` and occupies later private-conversation routing; the Brain was woken by the
        // report itself. Repository tickets and direct owners keep the old `person/failed` waiting state.
        if (report.state === 'failed' && ticket.execution?.backend === 'local' && (assignment.mode ?? 'delegated') === 'delegated') {
            this.tickets.end(ticket.id, 'executor', 'failed', at, undefined, { automatic: true })
        }
        return this.require(ticket.id)
    }
    /** The ticket, while it is open and `assignmentId` runs it. */
    private running(ticketId: string, assignmentId: string): Ticket | undefined {
        const ticket = this.require(ticketId)
        return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
    }
}
