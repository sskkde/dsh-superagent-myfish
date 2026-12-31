/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { isRequestedMarkdownFilename, liveTicket, type EngineForExecutor, type ExecutionRef, type Ticket } from '../../core/index.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { readTool, tool, type Tool } from './tool.ts'

export interface WorkerToolBundleRequest {
    readonly ticketId: string
    readonly execution: ExecutionRef
    readonly bundles: readonly string[]
    readonly reason: string
    readonly requestNumber: number
}

export interface ExecutorToolsHost {
    readonly engine: Pick<EngineForExecutor, 'report' | 'markUnrelatedAs' | 'handbackAs' | 'followForContextAs' | 'assertCurrent'>
    readonly store: Pick<Store, 'tickets' | 'atomic'>
    readonly sessions: Pick<Sessions, 'relay' | 'notify'>
    readonly resources: ResourceHost
    /** Optional trusted Router bridge; absence rejects requests instead of silently granting a Worker capability. */
    onToolBundleRequest?(request: WorkerToolBundleRequest): Promise<unknown> | unknown
    /** Optional T05/D6 bridge: whether this Worker ticket may ingest web-found sticker URLs (owner-private origin only). */
    canIngestStickerUrl?(ticket: Ticket): boolean
    /** Optional T05/D6 bridge: save candidate HTTPS image URLs through the host's SSRF-safe download and review path. */
    ingestStickerUrl?(input: { ticketId: string; execution: ExecutionRef; urls: string[]; tag?: string; tags?: string[] }): Promise<unknown>
    /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
    readonly github: SourceContext
}

/**
 * Tools of the worker Session opened for `execution`: the report tool cites that ticket/assignment/epoch, so a report from a
 * superseded Assignment is refused by the Engine instead of overwriting the current owner's state (R1 §7.2). Without a
 * trusted execution reference the worker cannot report at all — there is no ticketId-only compatibility path.
 */
export function executorTools(host: ExecutorToolsHost, ticket: Ticket, execution?: ExecutionRef): Tool[] {
    const ticketId = ticket.id
    const localExecution = ticket.execution?.backend === 'local'
    const githubLogin = host.github.deployment.mode === 'repository' ? host.github.deployment.github?.login ?? 'the agent account' : 'the agent account'
    /**
     * The trusted ref this Session was opened with, re-validated against the live ledger at EVERY tool call
     * (B05): after a supersede the old Assignment's Session can neither read this ticket's resources nor run
     * any control/report tool — the fence is the Engine's `requireCurrent`, not an open-time capture.
     */
    const ref = (): ExecutionRef => {
        if (execution === undefined) throw new Error('EXECUTION_REF_REQUIRED: this worker Session has no trusted Assignment ref')
        host.engine.assertCurrent(execution)
        return execution
    }
    const tools: Tool[] = [
        readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
            true, (resource, offset, limit, signal) => { ref(); return readResource(host.resources, resource, offset, limit, ticketId, signal) }),
        tool({
            name: 'orchestrator_request_tools',
            description: 'Request additional configured Worker capability bundles for this ticket. The request does not grant tools; the Router may ask Brain or the management owner for approval.',
            schema: z.object({
                bundles: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)).min(1).max(19)
                    .refine(bundles => new Set(bundles).size === bundles.length, 'Bundle ids must be unique.'),
                reason: z.string().trim().min(1).max(500),
            }).strict(),
            execute: async args => {
                const trusted = ref()
                const requestBundleCallback = host.onToolBundleRequest
                if (requestBundleCallback === undefined) throw new Error('WORKER_TOOL_REQUEST_UNAVAILABLE: Router callback is not configured')
                const requestNumber = host.store.atomic(() => {
                    host.engine.assertCurrent(trusted)
                    const current = host.store.tickets.get(ticketId)
                    if (current === undefined || !liveTicket(current) || current.execution === undefined) {
                        throw new Error('WORKER_TOOL_REQUEST_TICKET_INVALID: ticket is not live')
                    }
                    const count = current.execution.toolRequestCount ?? 0
                    if (!Number.isSafeInteger(count) || count < 0) throw new Error('WORKER_TOOL_REQUEST_STATE_INVALID')
                    if (count >= 3) throw new Error('WORKER_TOOL_REQUEST_LIMIT: maximum 3 requests per ticket')
                    const next = count + 1
                    host.store.tickets.save({ ...current, execution: { ...current.execution, toolRequestCount: next } })
                    return next
                })
                host.engine.assertCurrent(trusted)
                return await requestBundleCallback({ ticketId, execution: trusted, bundles: args.bundles, reason: args.reason, requestNumber })
            },
        }),
        tool({
            name: 'orchestrator_thread_unrelated',
            description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
            schema: z.object({
                thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
                reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
            }).strict(),
            execute: async args => { host.engine.markUnrelatedAs(ref(), args.thread, args.reason); return { removed: true, thread: args.thread } },
        }),
        tool({
            name: 'orchestrator_thread_follow',
            description: 'Follow a related thread, such as an Issue or another PR, for context only.',
            schema: z.object({
                thread: z.string().describe('Thread key, such as github:<number>.'),
                reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
            }).strict(),
            execute: async args => host.store.atomic(() => {
                const at = args.thread.indexOf(':')
                if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
                const followed = host.engine.followForContextAs(ref(), { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
                if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
                return { followed, thread: args.thread }
            }),
        }),
        tool({
            name: 'orchestrator_trigger_handback',
            description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
            schema: z.object({
                trigger_id: z.string().min(1),
                reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
            }).strict(),
            execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handbackAs(ref(), args.trigger_id, args.reason) }),
        }),
        tool({
            name: 'orchestrator_report',
            description: localExecution
                ? 'Report task status; submit Markdown results for controlled Outbox publication. Never send directly. Default delivery is chat: put a concise conclusion (at most 1000 characters) in summary. Writing or editing files in the workspace is not delivering them to the user: attach files to artifacts only when the assignment explicitly asks to export or send them. This is a local project ticket: implement and verify in the assigned directory; ready means the actual changes and relevant checks passed. No PR, commit or push is required unless the assignment explicitly asks; pr_number is optional.'
                : 'Report task status; submit Markdown results for controlled Outbox publication. Never send directly. Default delivery is chat: put a concise conclusion (at most 1000 characters) in summary. Writing or editing files in the workspace is not delivering them to the user: attach files to artifacts only when the assignment explicitly asks to export or send them.',
            schema: z.object({
                state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
                summary: z.string().min(1).describe('Concise user-visible conclusion; in default chat delivery keep it within 1000 characters.'),
                human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
                question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
                pr_number: z.number().int().positive().nullish().describe(localExecution
                    ? 'Optional for a local project ticket; omit when the assignment does not explicitly require a PR.'
                    : `The ticket's PR: its source PR, or one by ${githubLogin} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
                reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
                // R3 §3.2: the report's own revision, its input watermark, and the bounded document the publisher seals.
                report_revision: z.number().int().positive().optional().describe('This report\'s own revision within the assignment: strictly increasing.'),
                input_watermark: z.string().optional().describe('The id of the latest input this report was written against.'),
                document_body: z.string().max(262144).optional().describe('User-visible result body (Markdown, ≤256 KiB UTF-8): write the result text the user should see here (not only in summary), published only through the Outbox; summary remains a server-side fallback.'),
                document_kind: z.enum(['result', 'status_only']).optional().describe('result needs state=ready; status_only records verified state without a result.'),
                document_filename: z.string().min(1).max(120).refine(isRequestedMarkdownFilename, 'Use one safe, path-free .md filename.')
                    .optional().describe('Safe filename for one standalone Markdown result (≤65536 UTF-8 bytes).'),
                artifacts: z.array(z.object({ relative_name: z.string().min(1).max(400), mime: z.string().min(1).max(100) }).strict()).max(32).optional()
                    .describe('Controlled artifacts of this ticket\'s workspace to seal with the document; names are validated and denied lists enforced at sealing. Only include files when the assignment explicitly asks to export or send them to the user; workspace edits alone are not external delivery.'),
                unresolved_effect_ids: z.array(z.string().min(1).max(400)).max(64).optional()
                    .describe('Effects you could not verify (R3): a handoff carries them as facts; no owner may redo them blindly.'),
                unresolved_effect_bindings: z.array(z.object({
                    tool: z.string().min(1).max(100).describe('The tool name whose effect you could not verify.'),
                    args_digest: z.string().regex(/^[0-9a-f]{8,128}$/).describe('The sha256 digest of the exact arguments you sent.'),
                }).strict()).max(64).optional()
                    .describe('Machine-enforced form of the same effects: a later owner matching this call is refused; verify, never redo.'),
            }).strict(),
            execute: async (args, signal, exec) => {
                if (execution === undefined) throw new Error('This worker session has no trusted ExecutionRef; reporting is unavailable')
                const current = host.store.tickets.get(ticketId)
                if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
                const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
                // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
                const result = host.store.atomic(() => {
                    const refused = pull && claimPull(host.github, ticketId, pull)
                    if (refused) throw new Error(refused)
                    const report = {
                        state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
                        ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
                        ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}),
                        ...(args.report_revision !== undefined ? { reportRevision: args.report_revision } : {}),
                        ...(args.input_watermark !== undefined ? { inputWatermark: args.input_watermark } : {}),
                        ...(args.document_body !== undefined ? { documentBody: args.document_body } : {}),
                        ...(args.document_kind !== undefined ? { documentKind: args.document_kind } : {}),
                        ...(args.document_filename !== undefined ? { packageFilename: args.document_filename } : {}),
                        ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
                        ...(args.unresolved_effect_ids !== undefined ? { unresolvedEffectIds: args.unresolved_effect_ids } : {}),
                        ...(args.unresolved_effect_bindings !== undefined
                            ? { unresolvedEffectBindings: args.unresolved_effect_bindings.map(binding => ({ tool: binding.tool, argsDigest: binding.args_digest })) } : {})
                    }
                    const updated = host.engine.report(execution, report)
                    const relay = reportRelay(updated, report)
                    if (relay) host.sessions.relay(relay.id, relay.text)
                    const notification = relay ? 'orchestrator' : 'internal_only'
                    return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
                })
                // D1 (#77): a handoff or terminal report ends the Worker turn immediately. Progress, and every rejected
                // report that threw above (validation, PR claim, ended ticket, transaction rollback), leave the turn running.
                if (args.state !== 'progress') {
                    try { exec?.concludeTurn?.() } catch { /* a concluded turn must not throw from plumbing */ }
                }
                return result
            },
        }),
    ]
    const canIngestStickerUrl = host.canIngestStickerUrl
    const ingestStickerUrl = host.ingestStickerUrl
    if (canIngestStickerUrl !== undefined && ingestStickerUrl !== undefined && canIngestStickerUrl.call(host, ticket) === true) {
        const ingest = ingestStickerUrl
        tools.push(tool({
            name: 'sticker_ingest_url',
            description: 'Owner private chat tickets only: save candidate HTTPS image URLs obtained from web_search/web_fetch into the chat sticker library. Every URL goes through the host\'s existing SSRF-safe download and multimodal quality review; returns compact per-item status/reason codes without paths or base64. Do not call unless the user explicitly asked to store images in the library.',
            schema: z.object({
                urls: z.array(z.string().max(2048)).min(1).max(6).describe('1-6 candidate HTTPS image URLs.'),
                tag: z.string().max(64).optional().describe('Optional target tag the images are searched for.'),
                tags: z.array(z.string().max(64)).max(3).optional().describe('Optional extra tag hints.'),
            }).strict(),
            execute: async args => {
                const trusted = ref()
                return await ingest.call(host, { ticketId, execution: trusted, urls: args.urls, tag: args.tag, tags: args.tags })
            },
        }))
    }
    return tools
}
