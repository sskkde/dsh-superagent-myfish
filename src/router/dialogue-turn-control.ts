/**
 * D3/D4/D5: pure dialogue rhythm and barge-in policy. No I/O, timers, or host types live here so the Router can share
 * one deterministic contract with the Dialogue tool loop:
 *
 * - `REACT_EMOJI_MAP` is the closed semantic emoji whitelist (stable decimal `emoji_id` strings verified against the
 *   QQ bridge, e.g. `thumbs_up = '128077'`); a model never supplies a raw face id.
 * - `computeBubbleDelayMs` is the typing-pause curve for bubbles after the first (the first is always immediate).
 * - `shouldInterruptDialogue` decides whether a new human inbound is a barge-in for this conversation.
 * - `DialogueBargeInController` owns one `AbortController` per logical session and never lets a stale round clear or
 *   abort a newer one.
 */

/** Semantic reaction names accepted from the model. Keep this list small and stable. */
export const REACT_EMOJI_MAP = Object.freeze({
  thumbs_up: '128077',
  haha: '128514',
  heart: '10084',
  ok: '128076',
  cry: '128557',
  surprised: '128558',
  clap: '128079',
  salute: '129761',
  sweat: '128517',
  thinking: '129300',
} as const)

export type ReactEmoji = keyof typeof REACT_EMOJI_MAP
/** The stable decimal `emoji_id` string for one whitelisted reaction. */
export type ReactEmojiId = (typeof REACT_EMOJI_MAP)[ReactEmoji]

/** First bubble of a turn is sent without waiting. */
export const FIRST_BUBBLE_DELAY_MS = 0
export const MIN_BUBBLE_DELAY_MS = 600
export const MAX_BUBBLE_DELAY_MS = 2800
const BASE_BUBBLE_DELAY_MS = 450
const PER_CHAR_DELAY_MS = 55
const MIN_JITTER_MS = -150
const MAX_JITTER_MS = 250

/** Options for `computeBubbleDelayMs`; `index` is the 0-based position of the bubble in this turn. */
export interface BubbleDelayOptions {
  /** 0-based bubble index: 0 (the default) is the first bubble and always returns 0. */
  readonly index?: number
  /** Optional model-provided pause in milliseconds for bubbles after the first; clamped to the safe 0..2800 range. */
  readonly pause_ms?: number
  /** CamelCase alias for `pause_ms`, convenient for host-side callers. */
  readonly pauseMs?: number
  /** Uniform random source in `[0, 1)`; inject it in tests and leave it unset in production. */
  readonly rng?: () => number
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

function jitterMs(rng: (() => number) | undefined): number {
  const raw = rng === undefined ? Math.random() : rng()
  // A custom rng that returns garbage still yields a bounded jitter instead of NaN or a wild delay.
  const sample = Number.isFinite(raw) ? clamp(raw, 0, 1) : 0.5
  return clamp(Math.floor(sample * (MAX_JITTER_MS - MIN_JITTER_MS + 1)) + MIN_JITTER_MS, MIN_JITTER_MS, MAX_JITTER_MS)
}

/**
 * D4: the in-tool typing pause before emitting one bubble. The first bubble is direct (`0ms`); later bubbles use
 * `clamp(450 + chars * 55 + jitter(-150..250), 600, 2800)`. An explicit `pause_ms` replaces that curve and is itself
 * clamped to `0..2800ms` (a negative or absurd model value can neither rush nor stall a turn).
 */
export function computeBubbleDelayMs(text: string, options: BubbleDelayOptions = {}): number {
  const rawIndex = options.index
  const index = rawIndex === undefined || !Number.isFinite(rawIndex) ? 0 : Math.max(0, Math.floor(rawIndex))
  if (index === 0) return FIRST_BUBBLE_DELAY_MS
  const pause = options.pause_ms ?? options.pauseMs
  if (pause !== undefined && Number.isFinite(pause)) return clamp(Math.floor(pause), 0, MAX_BUBBLE_DELAY_MS)
  const length = typeof text === 'string' ? text.length : 0
  return clamp(BASE_BUBBLE_DELAY_MS + length * PER_CHAR_DELAY_MS + jitterMs(options.rng), MIN_BUBBLE_DELAY_MS, MAX_BUBBLE_DELAY_MS)
}

export type DialogueChannel = 'private' | 'group'

/** The inbound facts the Router knows before waking a Dialogue turn. */
export interface BargeInInput {
  readonly channel: DialogueChannel | string
  readonly mentionedBot?: boolean
  readonly replyToBot?: boolean
  readonly human?: boolean
}

/**
 * D5: only a new human inbound may cut a reply short. In a private chat every new human message does; in a group only
 * one that mentions the bot or replies to the bot does, so unrelated bystander chatter never aborts a reply.
 */
export function shouldInterruptDialogue({ channel, mentionedBot, replyToBot, human }: BargeInInput): boolean {
  if (human !== true) return false
  if (channel === 'private') return true
  if (channel === 'group') return mentionedBot === true || replyToBot === true
  return false
}

/**
 * D5: one active barge-in controller per logical Dialogue session. `interrupt` aborts only that session's round;
 * `end` is identity-checked so a finishing stale round can never delete (or otherwise disturb) a newer round that
 * registered after it. Registration always returns the controller the caller must hold for its own round.
 */
export class DialogueBargeInController {
  readonly #active = new Map<string, AbortController>()

  /** Register the active round of `sessionId`; a stale live round for the same session is superseded and aborted. */
  register(sessionId: string, controller: AbortController = new AbortController()): AbortController {
    const previous = this.#active.get(sessionId)
    if (previous !== undefined && previous !== controller) previous.abort('SUPERSEDED')
    this.#active.set(sessionId, controller)
    return controller
  }

  /** Alias for `register`, for call sites that read better as begin/end. */
  begin(sessionId: string, controller: AbortController = new AbortController()): AbortController {
    return this.register(sessionId, controller)
  }

  /** The controller currently registered for `sessionId`, including an already-aborted one awaiting `end`. */
  controllerOf(sessionId: string): AbortController | undefined {
    return this.#active.get(sessionId)
  }

  /** Whether `sessionId` has a registered round that has not been aborted yet. */
  isActive(sessionId: string): boolean {
    const controller = this.#active.get(sessionId)
    return controller !== undefined && !controller.signal.aborted
  }

  /** Abort the active round of one session only; returns whether a not-yet-aborted round was signalled. */
  interrupt(sessionId: string): boolean {
    const controller = this.#active.get(sessionId)
    if (controller === undefined || controller.signal.aborted) return false
    controller.abort('USER_INTERRUPTED')
    return true
  }

  /**
   * Clean up one round. Without a controller argument the session's current round is removed; with one, removal only
   * happens when it is still the registered round, so a late `end` from round N cannot clear round N+1.
   */
  end(sessionId: string, controller?: AbortController): boolean {
    const active = this.#active.get(sessionId)
    if (active === undefined) return false
    if (controller !== undefined && active !== controller) return false
    this.#active.delete(sessionId)
    return true
  }

  /** Drop every registered round (shutdown/tests only). */
  clear(): void {
    this.#active.clear()
  }
}
