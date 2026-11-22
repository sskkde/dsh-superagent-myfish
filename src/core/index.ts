/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export { MAX_REQUESTED_MARKDOWN_BYTES, MAX_REQUESTED_MARKDOWN_FILENAME_CHARS, isRequestedMarkdownFilename } from './document-filename.ts'
export * from './ports.ts'
export { Engine, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS, type EngineForExecutor, type EngineForMainSession, type EngineForPeople, type EngineForSettings,
  type EngineForSources, type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { routePlanOf, type RoutePlan } from './intake.ts'
export { key } from './ids.ts'
export { validateDialogueFinal, DIALOGUE_STATUSES, DIALOGUE_NEXT_ACTIONS, DIALOGUE_FILE_PATTERN } from './replies.ts'
export type { DialogueFinal, DialogueStatus, DialogueNextAction } from './replies.ts'
