/**
 * T04 (docs #35, spec D3/D4/D5/D9): dialogue rhythm configuration, RoleQueues sliding debounce with typing extension,
 * barge-in decision/controller isolation, emoji whitelist and bubble-delay clamping.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { DialogueConfigSchema, SettingsSchema } from '../src/policy.ts'
import { DialogueBargeInController, REACT_EMOJI_MAP, computeBubbleDelayMs, shouldInterruptDialogue, type BargeInInput } from '../src/router/dialogue-turn-control.ts'
import { RoleQueues } from '../src/router/role-queues.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const DIALOGUE_DEFAULTS = {
  toolLoopEnabled: true,
  maxBubblesPrivate: 4,
  maxBubblesGroup: 2,
  maxBubbleChars: 500,
  debounceCoalesceMs: 1500,
  debounceMaxWaitMs: 5000,
  typingEnabled: true,
  typingDebounceExtendEnabled: true,
  typingExtendMs: 1500,
  ackEmojiEnabled: false,
  ackDelayMs: 0,
}

describe('DialogueConfigSchema (D9)', () => {
  it('fills the documented defaults on an empty object and inside SettingsSchema', () => {
    expect(DialogueConfigSchema.parse({})).toEqual(DIALOGUE_DEFAULTS)
    expect(SettingsSchema.parse({}).dialogue).toEqual(DIALOGUE_DEFAULTS)
    expect(SettingsSchema.parse({}).dialogue.toolLoopEnabled).toBe(true)
  })

  it('accepts every inclusive lower and upper boundary', () => {
    expect(DialogueConfigSchema.parse({
      maxBubblesPrivate: 1, maxBubblesGroup: 1, maxBubbleChars: 50,
      debounceCoalesceMs: 0, debounceMaxWaitMs: 0, typingExtendMs: 0,
      ackEmojiEnabled: false, ackDelayMs: 0,
    })).toMatchObject({ maxBubblesPrivate: 1, maxBubblesGroup: 1, maxBubbleChars: 50, debounceCoalesceMs: 0, debounceMaxWaitMs: 0, typingExtendMs: 0 })
    expect(DialogueConfigSchema.parse({
      maxBubblesPrivate: 8, maxBubblesGroup: 4, maxBubbleChars: 2000,
      debounceCoalesceMs: 10_000, debounceMaxWaitMs: 30_000, typingExtendMs: 5000,
      ackEmojiEnabled: true, ackDelayMs: 60_000,
    })).toMatchObject({ maxBubblesPrivate: 8, maxBubblesGroup: 4, maxBubbleChars: 2000, debounceCoalesceMs: 10_000, debounceMaxWaitMs: 30_000, typingExtendMs: 5000 })
  })

  it('rejects out-of-range values, non-integers, wrong types and unknown keys', () => {
    const invalid: unknown[] = [
      { maxBubblesPrivate: 0 }, { maxBubblesPrivate: 9 }, { maxBubblesGroup: 0 }, { maxBubblesGroup: 5 },
      { maxBubbleChars: 49 }, { maxBubbleChars: 2001 }, { debounceCoalesceMs: -1 }, { debounceCoalesceMs: 10_001 },
      { debounceMaxWaitMs: -1 }, { debounceMaxWaitMs: 30_001 }, { typingExtendMs: -1 }, { typingExtendMs: 5001 },
      { maxBubblesPrivate: 2.5 }, { toolLoopEnabled: 'yes' }, { typingEnabled: 1 },
      { ackEmojiEnabled: 'yes' }, { ackDelayMs: -1 }, { ackDelayMs: 60_001 }, { ackDelayMs: 1.5 },
      { unknownKey: true },
    ]
    for (const value of invalid) expect(() => DialogueConfigSchema.parse(value)).toThrow()
    // SettingsSchema is strict too, so a typo cannot ride along beside a valid dialogue block.
    expect(() => SettingsSchema.parse({ dialogue: { ...DIALOGUE_DEFAULTS, extra: true } })).toThrow()
  })

  it('keeps the legacy persisted ack fields parseable under strict settings', () => {
    const legacy = { ...DIALOGUE_DEFAULTS, ackEmojiEnabled: true, ackDelayMs: 10_000 }
    expect(legacy).toMatchObject({ ackEmojiEnabled: true, ackDelayMs: 10_000 })
    expect(DialogueConfigSchema.parse(legacy)).toEqual(legacy)
    expect(SettingsSchema.parse({ dialogue: legacy }).dialogue).toEqual(legacy)
  })
})

describe('RoleQueues debounce (D6)', () => {
  it('computes nextReadyAt from the sliding coalesce window and clears it when drained', () => {
    let now = 0
    const queues = new RoleQueues({ coalesceMs: 1500, maxWaitMs: 5000, now: () => now })
    expect(queues.nextReadyAt('dialogue', 'session')).toBeUndefined()
    expect(queues.extendCoalesce('dialogue', 'session', 1000)).toBeUndefined()

    queues.enqueue('dialogue', 'session', { id: 'm1', at: now })
    expect(queues.nextReadyAt('dialogue', 'session')).toBe(1500)
    now = 1000
    queues.enqueue('dialogue', 'session', { id: 'm2', at: now })
    expect(queues.nextReadyAt('dialogue', 'session')).toBe(2500)
    expect(queues.next('dialogue', 'session')).toBeUndefined()
    now = 2500
    expect(queues.next('dialogue', 'session')?.items.map(item => item.id)).toEqual(['m1', 'm2'])
    expect(queues.nextReadyAt('dialogue', 'session')).toBeUndefined()
  })

  it('extends the window for typing but never beyond firstEnqueuedAt + maxWaitMs', () => {
    let now = 0
    const queues = new RoleQueues({ coalesceMs: 1500, maxWaitMs: 5000, now: () => now })
    queues.enqueue('dialogue', 'session', { id: 'm1', at: now })
    expect(queues.extendCoalesce('dialogue', 'session', 1000)).toBe(2500)
    // A long typing stream accumulates, but the hard cap from the first item wins.
    expect(queues.extendCoalesce('dialogue', 'session', 3000)).toBe(5000)
    expect(queues.extendCoalesce('dialogue', 'session', 60_000)).toBe(5000)
    now = 4999
    expect(queues.next('dialogue', 'session')).toBeUndefined()
    now = 5000
    expect(queues.next('dialogue', 'session')?.items.map(item => item.id)).toEqual(['m1'])
  })

  it('rejects invalid extensions and leaves other sessions/roles untouched', () => {
    let now = 0
    const queues = new RoleQueues({ coalesceMs: 1000, maxWaitMs: 2000, now: () => now })
    queues.enqueue('dialogue', 'a', { id: 'a1', at: now })
    queues.enqueue('brain', 'a', { id: 'b1', at: now })
    expect(queues.extendCoalesce('dialogue', 'a', -1)).toBeUndefined()
    expect(queues.extendCoalesce('dialogue', 'a', Number.NaN)).toBeUndefined()
    expect(queues.extendCoalesce('dialogue', 'a', Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(queues.extendCoalesce('dialogue', 'missing', 1000)).toBeUndefined()
    expect(queues.extendCoalesce('dialogue', 'a', 500)).toBe(1500)
    expect(queues.nextReadyAt('brain', 'a')).toBe(1000)
  })

  it('hot-updates coalesce/maxWait through configure while keeping pending work', () => {
    let now = 0
    const queues = new RoleQueues({ coalesceMs: 500, maxWaitMs: 1000, maxPending: 4, now: () => now })
    expect(queues.config).toEqual({ coalesceMs: 500, maxWaitMs: 1000, maxPending: 4 })
    queues.enqueue('dialogue', 'session', { id: 'm1', at: now })
    expect(queues.nextReadyAt('dialogue', 'session')).toBe(500)
    expect(queues.configure({ coalesceMs: 200, maxWaitMs: 10_000 })).toEqual({ coalesceMs: 200, maxWaitMs: 10_000, maxPending: 4 })
    expect(queues.nextReadyAt('dialogue', 'session')).toBe(200)
    now = 200
    expect(queues.next('dialogue', 'session')?.items.map(item => item.id)).toEqual(['m1'])
  })
})

describe('REACT_EMOJI_MAP (D3)', () => {
  it('exposes exactly the ten semantic reactions as unique decimal emoji_id strings', () => {
    expect(Object.keys(REACT_EMOJI_MAP).sort()).toEqual(['clap', 'cry', 'haha', 'heart', 'ok', 'salute', 'surprised', 'sweat', 'thinking', 'thumbs_up'])
    expect(REACT_EMOJI_MAP.thumbs_up).toBe('128077')
    const ids = Object.values(REACT_EMOJI_MAP)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^\d+$/)
  })
})

describe('computeBubbleDelayMs (D4)', () => {
  it('sends the first bubble immediately and treats non-positive or invalid indexes as first', () => {
    expect(computeBubbleDelayMs('hello')).toBe(0)
    expect(computeBubbleDelayMs('hello', { index: 0 })).toBe(0)
    expect(computeBubbleDelayMs('hello', { index: -1, rng: () => 0.5 })).toBe(0)
    expect(computeBubbleDelayMs('hello', { index: Number.NaN, rng: () => 0.5 })).toBe(0)
  })

  it('applies only the character curve plus deterministic jitter to later bubbles', () => {
    // floor(0.5 * 401) - 150 = 50; 450 + 5 * 55 + 50 = 775.
    expect(computeBubbleDelayMs('hello', { index: 1, rng: () => 0.5 })).toBe(775)
    // Just below the floor: 450 + 5 * 55 - 150 = 575 -> 600; one more character crosses it exactly (630).
    expect(computeBubbleDelayMs('xxxxx', { index: 1, rng: () => 0 })).toBe(600)
    expect(computeBubbleDelayMs('xxxxxx', { index: 1, rng: () => 0 })).toBe(630)
    expect(computeBubbleDelayMs('x', { index: 1, rng: () => 0 })).toBe(600)
    // Maximum jitter: 38 characters stay below the ceiling (2790ms), 39 clamp to it.
    expect(computeBubbleDelayMs('x'.repeat(38), { index: 1, rng: () => 1 })).toBe(2790)
    expect(computeBubbleDelayMs('x'.repeat(39), { index: 1, rng: () => 1 })).toBe(2800)
    expect(computeBubbleDelayMs('x'.repeat(100), { index: 1, rng: () => 1 })).toBe(2800)
    // A fractional index floors down; every later bubble still uses the same curve.
    expect(computeBubbleDelayMs('hello', { index: 2.9, rng: () => 0.5 })).toBe(775)
  })
})

describe('shouldInterruptDialogue (D5)', () => {
  it('interrupts only human private messages or group mentions/replies to the bot', () => {
    const cases: readonly (readonly [BargeInInput, boolean])[] = [
      [{ channel: 'private', human: true }, true],
      [{ channel: 'private', human: true, mentionedBot: false, replyToBot: false }, true],
      [{ channel: 'group', human: true }, false],
      [{ channel: 'group', human: true, mentionedBot: true }, true],
      [{ channel: 'group', human: true, replyToBot: true }, true],
      [{ channel: 'group', human: false, mentionedBot: true, replyToBot: true }, false],
      [{ channel: 'private', human: false }, false],
      [{ channel: 'unknown', human: true, mentionedBot: true }, false],
    ]
    for (const [input, expected] of cases) expect(shouldInterruptDialogue(input)).toBe(expected)
  })
})

describe('DialogueBargeInController (D5)', () => {
  it('interrupts only the target logical session', () => {
    const controller = new DialogueBargeInController()
    const privateRound = controller.register('dialogue:private:1')
    const groupRound = controller.register('dialogue:group:2')
    expect(controller.isActive('dialogue:private:1')).toBe(true)
    expect(controller.interrupt('dialogue:private:1')).toBe(true)
    expect(privateRound.signal.aborted).toBe(true)
    expect(groupRound.signal.aborted).toBe(false)
    expect(controller.interrupt('dialogue:private:1')).toBe(false)
    expect(controller.interrupt('dialogue:private:unknown')).toBe(false)
  })

  it('lets a stale round end without clearing its successor', () => {
    const controller = new DialogueBargeInController()
    const first = controller.register('dialogue:private:1')
    expect(controller.end('dialogue:private:1', first)).toBe(true)
    expect(controller.controllerOf('dialogue:private:1')).toBeUndefined()

    const second = controller.register('dialogue:private:1')
    expect(controller.end('dialogue:private:1', first)).toBe(false)
    expect(controller.controllerOf('dialogue:private:1')).toBe(second)
    expect(controller.isActive('dialogue:private:1')).toBe(true)
    expect(controller.interrupt('dialogue:private:1')).toBe(true)
    expect(second.signal.aborted).toBe(true)
  })

  it('supersedes a stale live round on re-registration and supports begin/clear aliases', () => {
    const controller = new DialogueBargeInController()
    const stale = controller.register('session')
    const fresh = controller.begin('session')
    expect(stale.signal.aborted).toBe(true)
    expect(controller.controllerOf('session')).toBe(fresh)
    expect(controller.end('session')).toBe(true)
    expect(controller.end('session')).toBe(false)
    controller.begin('one')
    controller.begin('two')
    controller.clear()
    expect(controller.controllerOf('one')).toBeUndefined()
    expect(controller.controllerOf('two')).toBeUndefined()
  })
})

describe('Settings dialogue block (D9 hot update)', () => {
  let h: Host | undefined
  afterEach(async () => { await h?.stop(); h = undefined })

  it('reads defaults, saves a runtime override, and rolls back through the same block API', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    expect(store.settings().dialogue).toEqual(DIALOGUE_DEFAULTS)
    expect(settings.view().dialogue.value).toEqual(DIALOGUE_DEFAULTS)
    expect(settings.block('dialogue')).toEqual({ block: 'dialogue', revision: store.blockRevision('dialogue'), value: DIALOGUE_DEFAULTS })

    const revision = store.blockRevision('dialogue')
    const override = { ...DIALOGUE_DEFAULTS, toolLoopEnabled: false, maxBubblesPrivate: 6, debounceCoalesceMs: 750, typingExtendMs: 2000 }
    expect(await settings.save('dialogue', override, revision, 'panel')).toMatchObject({ saved: true, policy_changed: false })
    expect(store.settings().dialogue).toEqual(override)
    expect(settings.view().dialogue).toMatchObject({ value: override })
    expect(settings.block('dialogue').value).toEqual(override)
    expect(store.blockRevision('dialogue')).toBeGreaterThan(revision)

    // One-click fallback: the same block restores the legacy single-text defaults.
    await settings.save('dialogue', DIALOGUE_DEFAULTS, store.blockRevision('dialogue'), 'panel')
    expect(store.settings().dialogue).toEqual(DIALOGUE_DEFAULTS)
    // Invalid saves are rejected and leave the persisted block unchanged.
    await expect(settings.save('dialogue', { ...DIALOGUE_DEFAULTS, maxBubblesPrivate: 99 }, store.blockRevision('dialogue'), 'panel')).rejects.toThrow()
    expect(store.settings().dialogue).toEqual(DIALOGUE_DEFAULTS)
  })
})
