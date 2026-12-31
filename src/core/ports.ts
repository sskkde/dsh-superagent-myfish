/** Ports the core depends on. Sources, policies, assessors, executors, and channels are project-specific. */
import type { Assignment, ChannelRef, Decision, DecisionKind, ExecutionRef, Mandate, MandateBasis, ReportState, Strength, Thread, Ticket, TicketDeliveryMode, TicketEndBy, TicketOutcome, Trigger }
  from './model.ts'
import type { Reason } from './reasons.ts'

/** Gate admission result: either inadmissible with a reason code, or admissible with strength and MandateBasis. */
export type GateResult = { admissible: false; reason: string } | { admissible: true; strength: Strength; basis: MandateBasis }

/** Whether a Source receives a Trigger; `observed` when it also receives messages not addressed to the agent, and `row` the receiving scope the Policy's admission table names, such as a chat. */
export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }
/** Source configuration as the domain sees it: listening scope per trigger or per recorded Mandate basis. */
export interface SourceScope {
  scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult
}

/** Versioned rules; `gate` decides who may originate work. Source scope is not part of Policy. */
export interface Policy {
  version: string
  paused: boolean
  gate(trigger: Trigger, thread: Thread, tickets: Ticket[]): GateResult
  /** Re-check a mandate's gate-layer basis under this policy, such as before an ended ticket resumes. */
  revalidate(mandate: Mandate): boolean
  /** Whether an inferred candidate may be accepted on the rules its assessment matched: assessments accept, and each rule is enabled. */
  admitsInferred(rules: readonly string[]): boolean
  /** How long an assessor may take before an eval is recorded as unavailable. */
  evalTimeoutMs: number
}

/** What the assessor receives: bounded facts, never authority. */
export interface Candidate {
  evalId: string
  thread: Thread
  triggers: Trigger[]
  strength: Strength
  policyVersion: string
  /** Every ticket on the thread, including ended ones, for duplicate judgement. */
  tickets: Ticket[]
}

export type AssessmentOutcome =
  | { kind: 'ignore'; reason: string | Reason; audit?: Record<string, unknown> }
  | { kind: 'unavailable'; reason: string | Reason; audit?: Record<string, unknown> }
  /** An accept: `rules` the assessment matched, `name` the ticket's requested short name, and `note` a routing note for its worker. */
  | { kind: 'accept'; title: string; scope: string; reason: string | Reason; rules?: string[]; audit?: Record<string, unknown>;
    name?: string; note?: string; project?: string;
    /**
     * D3 (#58): how the ticket's result is delivered. Absent means `'chat'`; only `'file'` when the user explicitly
     * asked for a report, an exported document or a sent file.
     */
    deliveryMode?: TicketDeliveryMode;
    /**
     * R3 §3.1: the Router's trusted execution mode for the first Assignment. Absent defaults to `delegated` (the
     * classic Worker launch); the QQ Router fixes `direct` for its accepted short tasks — the deciding model cannot
     * choose it, and a direct first Assignment never starts through the Executor's launch path.
     */
    executionMode?: 'direct' | 'delegated' }
  | { kind: 'stop'; ticketId: string; reason: string | Reason; audit?: Record<string, unknown> }

/** Semantic judgement. `request` queues the assessment, idempotently per `evalId`; the outcome returns through `Engine.decide`. */
export interface Assessor {
  request(candidate: Candidate): void
  /** Called whenever an eval ends, decided or not, so the assessor drops what it kept for it. */
  release?(evalId: string): void
}

/**
 * Executes assignments; concurrency and workspace management are its own concern. The Engine calls it inside its
 * commands, so each method only queues work, which reports back through the Engine's callbacks.
 */
export interface Executor {
  /** Queue a pending assignment for launch; reports back through `Engine.assignmentStarted` or a `failed` report. */
  start(ticket: Ticket, assignment: Assignment): void
  /**
   * Queue delivery of the ticket's waiting Inputs to its running assignment; reports back through `Engine.inputsDelivered`
   * or `Engine.deliveryFailed`, and through `Engine.inputsRead` once its worker's Session takes them into a step.
   */
  deliver(ticket: Ticket, assignment: Assignment): void
  /** End an assignment's work, such as cancelling its Session's turn; called after the ticket or assignment has already ended in the domain. */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void
}

/**
 * The artifact payload of an outbound intent (R3 §3.4, contract §8.1): the sealed package the Outbox delivers. A file is
 * an artifact payload on the one Outbox — never a path stuffed into the legacy text string, and never a second queue.
 */
export interface ArtifactPayload {
  manifestId: string
  manifestRevision: number
  packageArtifactId: string
  bytes: number
  packageSha256: string
  /** The neutral outer filename (`task-<public_id>-r<revision>.md|zip`); not a task fact. */
  filename: string
  /** The stable delivery key binding target, notice kind, document origin, manifest revision and package hash. */
  deliveryKey: string
  noticeKind: string
}

/**
 * A message for a Channel; `ticketId` names the Ticket it is for, when there is one. `execution` is the trusted owner the
 * message was composed under (R1 §7.2): the sender re-checks it against the live ledger before dispatching, so an intent
 * queued by a superseded Assignment is never sent.
 */
export interface DialogueRoleDeliveryBinding {
  /** Trusted scope and generation of the Dialogue transcript that composed this one outbound message. */
  readonly role: 'dialogue'
  readonly logicalSessionId: string
  readonly purpose: string
  readonly generation: number
  readonly audience: 'group' | 'private' | 'task'
  readonly taskRef?: string
  readonly agentSessionId: string
}
/**
 * T04 (#98): controlled sticker/image payloads on the one Outbox. `contentBase64` is in-memory only: the Outbox strips
 * it before persisting a receipt and records only the compact de-identified text summary (`[表情包: <tag>]` / `[图片]`).
 */
export interface OutboundImagePayloadBase {
  /** Whitelisted image MIME (`image/png` / `image/jpeg` / `image/gif` / `image/webp`). */
  mime: string
  /** Base64-encoded bytes; never written to the durable receipt or memory capture. */
  contentBase64?: string
  /** OneBot image `sub_type`: 1 = animated/market sticker, 0 = ordinary image. */
  subType?: number
  /** Compact summary sent alongside the image segment (for example `[动画表情]`). */
  summary?: string
}
export interface OutboundStickerPayload extends OutboundImagePayloadBase {
  kind: 'sticker'
  /** Local sticker library record id. */
  stickerId: string
  /** Sticker tag used for the compact canonical summary; never a path or filename. */
  tag: string
}
export interface OutboundImagePayload extends OutboundImagePayloadBase {
  kind: 'image'
  /** Optional controlled reference (never a local path). */
  imageId?: string
}
export interface OutboundMessage { id: string; channel: ChannelRef; text: string; kind: 'acknowledgement' | 'reply' | 'notice'; ticketId?: string;
  execution?: ExecutionRef; artifact?: ArtifactPayload; sticker?: OutboundStickerPayload; image?: OutboundImagePayload;
  /** Present only for a fresh Dialogue-composed receipt; legacy unbound intents retain their behavior. */ roleSession?: DialogueRoleDeliveryBinding }
/** A queued message waits (`pending`), went out (`sent`), or was dropped because its conversation can never receive it (`dropped`). */
export type ReplyStatus = 'pending' | 'sent' | 'dropped'
/** The messages queued for Channels; the Engine queues them inside its commands, and a sender delivers them later. */
export interface Outbox {
  /** Queue a message idempotently; an id queued before keeps its first message. */
  send(message: OutboundMessage): void
  /** Whether a message was queued, and what became of it. */
  status(id: string): ReplyStatus | undefined
  /** Withdraw a message that has not gone out. */
  withdraw(id: string): void
}

/** What the Engine reports after a change, by event type. */
export interface DomainEvents {
  'trigger.received': { triggerId: string; threads: string[] }
  'eval.started': { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength }
  'decision.recorded': { decisionId: string; kind: DecisionKind; threadKey: string }
  'ticket.created': { ticketId: string; decisionId: string; strength: Strength }
  'ticket.resumed': { ticketId: string; triggerId: string }
  'ticket.ended': { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string; /** Set when the end closed the ticket's `failed` report automatically (D5): no second Brain wake. */ automatic?: true }
  'assignment.started': { ticketId: string; assignmentId: string }
  'assignment.ended': { ticketId: string; assignmentId: string; reason: string }
  /** A report was recorded on the current Assignment (R3 §3.2): the publisher drives document sealing from it. */
  'assignment.reported': { ticketId: string; assignmentId: string; state: ReportState; hasDocument: boolean; documentKind?: 'result' | 'status_only' }
  'thread.subscribed': { threadKey: string; ticketId: string }
  /** A person dropped every ticket's Subscription, or a ticket's Executor its own, for `reason`. */
  'thread.unsubscribed': { threadKey: string; ticketId: string; by: 'person' | 'executor'; reason?: string }
  'trigger.requeued': { triggerId: string }
  /** A person's follow-up that reached tickets and that an earlier version also queued for Eval left the queue. */
  'trigger.followup': { triggerId: string }
  'policy.changed': { from: string; to: string }
}
export type DomainEvent = { [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] } }[keyof DomainEvents]

/** Durable state. Every method is synchronous so `atomic` can wrap a unit of work. */
export interface Repositories {
  atomic<T>(work: () => T): T
  triggers: {
    get(id: string): Trigger | undefined
    save(trigger: Trigger): void
    disposition(id: string): import('./model.ts').TriggerDisposition | undefined
    saveDisposition(id: string, value: import('./model.ts').TriggerDisposition): void
  }
  threads: {
    get(key: string): Thread | undefined
    save(thread: Thread): void
    list(): Thread[]
    /** Threads with Triggers queued for Eval or an Eval in progress. */
    active(): Thread[]
  }
  tickets: {
    get(id: string): Ticket | undefined
    save(ticket: Ticket): void
    list(): Ticket[]
    open(): Ticket[]
    /** Tickets with undelivered Inputs or a pending or running Assignment, which is always the latest. */
    active(): Ticket[]
  }
  decisions: {
    get(id: string): Decision | undefined
    save(decision: Decision): void
    byThread(key: string): Decision[]
  }
}
