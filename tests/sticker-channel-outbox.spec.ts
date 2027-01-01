/**
 * T04 (docs #98): sticker/image delivery through the one Outbox → SourceRegistry → QqChannel.sendImage →
 * bridge.sendRouterImage, and owner-private inbound image attachments with silent sticker ingest routing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Effects, Outbox, Store, createQqChannelHost, qqSourceKind } from '../src/index.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import type { ChannelPolicy } from '../src/channel/acl.ts'
import type { QqBridgeImagePayload, QqBridgeImageResult, QqInboundImage, QqAttachmentRef } from '../src/channel/qq-channel.ts'
import { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** Minimal PNG header (signature + IHDR) that the magic-byte/dimension inspector accepts. */
function pngBytes(width = 64, height = 64): Buffer {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const POLICY: ChannelPolicy = { owner_ids: ['10001'], allowed_groups: ['20001'] }

interface OutboxRig {
  store: Store
  outbox: Outbox
  imageSends: QqBridgeImagePayload[]
  textSends: { text: string }[]
  settled: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image'; state: 'sent' | 'unknown' | 'failed'; reason?: string }[]
  close(): void
}

function outboxRig(options: { imageBehavior?: () => QqBridgeImageResult } = {}): OutboxRig {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-outbox-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) },
    () => 1_700_000_000_000)
  const imageSends: QqBridgeImagePayload[] = []
  const textSends: { text: string }[] = []
  const settled: OutboxRig['settled'] = []
  const sendViaBridge = async (payload: { channel: 'private' | 'group'; conversation_id: string; text: string; client_msg_id: string }) => {
    textSends.push({ text: payload.text })
    return { status: 'sent' as const, message_id: `TXT-${textSends.length}` }
  }
  const sendViaBridgeImage = async (payload: QqBridgeImagePayload): Promise<QqBridgeImageResult> => {
    imageSends.push(payload)
    return options.imageBehavior?.() ?? { ok: true, status: 'sent' as const, message_id: `IMG-${imageSends.length}` }
  }
  const sources = new SourceRegistry(() => SettingsSchema.parse({ sources: { qq: { enabled: true, config: {} } } }))
  sources.register(qqSourceKind({ sendViaBridge, sendViaBridgeImage, policy: () => POLICY }) as never)
  const outbox = new Outbox({ store, effects, sources, commands: {} as Commands, paused: () => false,
    onDeliverySettled: info => { settled.push(info) } })
  effects.start()
  return { store, outbox, imageSends, textSends, settled, close: () => store.close() }
}

describe('T04 Outbox sticker/image outbound (docs #98)', () => {
  it('sends a sticker via Outbox → SourceRegistry → QqChannel.sendImage → bridge.sendRouterImage and persists only a compact summary', async () => {
    const rig = outboxRig()
    const bytes = pngBytes()
    const base64 = bytes.toString('base64')
    const message: OutboundMessage = {
      id: 'intent-sticker-1',
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
      text: '', kind: 'reply',
      sticker: { kind: 'sticker', stickerId: 'sticker-1', tag: '摸鱼', mime: 'image/png', contentBase64: base64, subType: 1, summary: '[动画表情]' },
    }
    rig.outbox.send(message)
    await rig.outbox.sent()

    expect(rig.outbox.status('intent-sticker-1')).toBe('sent')
    expect(rig.imageSends).toHaveLength(1)
    expect(rig.imageSends[0]).toMatchObject({
      channel: 'private', conversation_id: '10001', content_base64: base64, mime: 'image/png',
      sub_type: 1, summary: '[动画表情]', client_msg_id: 'intent-sticker-1',
    })
    expect(rig.textSends).toEqual([])
    expect(rig.settled).toEqual([{ intentId: 'intent-sticker-1', kind: 'image', state: 'sent' }])

    const receipt = rig.store.receipts.get('intent-sticker-1')!
    expect(receipt.text).toBe('[表情包: 摸鱼]')
    const persisted = JSON.stringify(receipt)
    expect(persisted).not.toContain(base64)
    expect(persisted).not.toContain('contentBase64')
    expect(receipt.sticker).toBeDefined()
    expect(receipt.sticker?.contentBase64).toBeUndefined()
    rig.close()
  })

  it('sends an ordinary image intent with sub_type 0 and a compact [图片] summary (no base64 persisted)', async () => {
    const rig = outboxRig()
    const bytes = pngBytes()
    const base64 = bytes.toString('base64')
    rig.outbox.send({
      id: 'intent-image-1',
      channel: { source: 'qq', thread: '20001', address: { kind: 'group', conversation_id: '20001' } },
      text: '', kind: 'reply',
      image: { kind: 'image', mime: 'image/png', contentBase64: base64, subType: 0 },
    })
    await rig.outbox.sent()

    expect(rig.outbox.status('intent-image-1')).toBe('sent')
    expect(rig.imageSends[0]).toMatchObject({
      channel: 'group', conversation_id: '20001', sub_type: 0, mime: 'image/png', client_msg_id: 'intent-image-1',
    })
    const receipt = rig.store.receipts.get('intent-image-1')!
    expect(receipt.text).toBe('[图片]')
    expect(JSON.stringify(receipt)).not.toContain(base64)
    expect(rig.settled).toEqual([{ intentId: 'intent-image-1', kind: 'image', state: 'sent' }])
    rig.close()
  })

  it('settles a non-retryable pre-submit image refusal as failed and never resends it', async () => {
    const rig = outboxRig({ imageBehavior: () => ({ ok: false, status: 'failed', provably_not_submitted: true,
      retryable: false, code: 'HOST_CAPABILITY_REQUIRED', reason: 'host capability required' }) })
    const bytes = pngBytes()
    const id = 'intent-image-refused'
    rig.outbox.send({
      id,
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
      text: '', kind: 'reply',
      image: { kind: 'image', mime: 'image/png', contentBase64: bytes.toString('base64'), subType: 0 },
    })
    await rig.outbox.sent()
    expect(rig.imageSends).toHaveLength(1)
    expect(rig.store.deliveries.get(id)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(rig.settled).toEqual([{ intentId: id, kind: 'image', state: 'failed', reason: 'HOST_CAPABILITY_REQUIRED' }])
    await rig.outbox.sent()
    expect(rig.imageSends).toHaveLength(1)
    rig.close()
  })

  it('settles an uncertain image transport result as unknown and never resends it', async () => {
    const rig = outboxRig({ imageBehavior: () => ({ ok: false, status: 'unknown', reason: 'upload timeout' }) })
    const bytes = pngBytes()
    const id = 'intent-image-unknown'
    rig.outbox.send({
      id,
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
      text: '', kind: 'reply',
      image: { kind: 'image', mime: 'image/png', contentBase64: bytes.toString('base64'), subType: 0 },
    })
    await rig.outbox.sent()
    expect(rig.imageSends).toHaveLength(1)
    expect(rig.store.deliveries.get(id)).toMatchObject({ state: 'unknown', may_have_submitted: true })
    expect(rig.settled).toEqual([{ intentId: id, kind: 'image', state: 'unknown', reason: 'OUTCOME_UNKNOWN' }])
    await rig.outbox.sent()
    expect(rig.imageSends).toHaveLength(1)
    rig.close()
  })

  it('drops a dialogue receipt and forgets its in-memory image bytes when dialogue delivery is not allowed', async () => {
    const rig = outboxRig()
    const bytes = pngBytes()
    const id = 'intent-dialogue-sticker-dropped'
    rig.outbox.send({
      id,
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
      text: '', kind: 'reply',
      sticker: {
        kind: 'sticker', stickerId: 'sticker-1', tag: '摸鱼', mime: 'image/png',
        contentBase64: bytes.toString('base64'), subType: 1, summary: '[动画表情]',
      },
      roleSession: {
        role: 'dialogue', logicalSessionId: 'dialogue:private:10001', purpose: 'chat', generation: 1,
        audience: 'private', agentSessionId: 'dialogue-session-1',
      },
    })
    await rig.outbox.sent()

    expect(rig.outbox.status(id)).toBe('dropped')
    expect(rig.store.receipts.get(id)?.dropped?.reason).toBe('channelIgnored')
    expect((rig.outbox as unknown as { imagePayloads: Map<string, unknown> }).imagePayloads.has(id)).toBe(false)
    expect(rig.imageSends).toHaveLength(0)
    expect(rig.textSends).toEqual([])
    expect(rig.settled).toEqual([{ intentId: id, kind: 'image', state: 'failed', reason: 'DIALOGUE_MATERIAL_WITHDRAWN' }])
    rig.close()
  })
})

interface InboundRig {
  channel: ReturnType<typeof createQqChannelHost>
  sessionId: string
  store: Store
  received: Trigger[]
  saved: { data: Uint8Array; mediaType: string; name: string }[]
  fetched: string[]
  ingested: { buffer: Uint8Array; filename?: string }[]
  imageBytes: Buffer
  inbound(eventId: string, overrides?: Record<string, unknown>): Record<string, unknown>
  close(): void
}

function inboundRig(options: { failSaveAt?: number } = {}): InboundRig {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-inbound-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  const imageBytes = pngBytes()
  const received: Trigger[] = []
  const saved: { data: Uint8Array; mediaType: string; name: string }[] = []
  const fetched: string[] = []
  const ingested: { buffer: Uint8Array; filename?: string }[] = []
  let saveAttempts = 0
  const channel = createQqChannelHost({
    store,
    receive: trigger => { received.push(trigger); return 'stored' },
    policy: () => POLICY,
    transportToken: () => 't04-test-token',
    sendViaBridge: async () => ({ status: 'sent' as const, message_id: 'TXT-1' }),
    fetchImage: async url => { fetched.push(url); return { ok: true as const, buffer: imageBytes } },
    saveImage: async input => {
      saveAttempts += 1
      if (saveAttempts === options.failSaveAt) throw new Error('saveImage failed')
      saved.push({ data: input.data, mediaType: input.mediaType, name: input.name })
      const ref: QqAttachmentRef = {
        attachmentId: `att-${saved.length}`, mediaType: input.mediaType, bytes: input.data.byteLength, width: 64, height: 64,
      }
      return ref
    },
    ingestSticker: async input => { ingested.push({ buffer: input.buffer, filename: input.filename }); return { ok: true } },
  })
  const auth = channel.authenticateTransport('t04-test-token', 90000)
  if (!auth.ok) throw new Error('transport auth failed')
  const sessionId = auth.session_id
  function inbound(eventId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schema_version: 1, source: 'qq', bot_id: 90000, channel: 'private', conversation_id: '10001',
      source_event_id: eventId, event_key: `qq:v1:90000:private:10001:${eventId}`,
      actor: { id: '10001', display_name: 'owner' }, content: { text: '' },
      signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false }, received_at_ms: 1_700_000_000_000,
      ...overrides,
    }
  }
  return { channel, sessionId, store, received, saved, fetched, ingested, imageBytes, inbound, close: () => store.close() }
}

function imageItem(overrides: Partial<QqInboundImage> = {}): QqInboundImage {
  return { kind: 'image', sub_type: 0, summary: '', url: 'https://example.invalid/a.png', file: 'a.png', ...overrides }
}

describe('T04 owner-private inbound images (docs #98)', () => {
  it('attaches the viewing image and silently ingests a private sub_type 1 sticker with empty text', async () => {
    const h = inboundRig()
    const receipt = await h.channel.handler(h.inbound('evt-sticker-1', {
      content: { text: '', images: [imageItem({ kind: 'image', sub_type: 1, summary: '[动画表情]' })] },
    }), { session_id: h.sessionId })
    expect(receipt.status).toBe('accepted')
    await Promise.resolve()

    expect(h.received).toHaveLength(1)
    const trigger = h.received[0]!
    expect(trigger.text).toBe('[表情包]')
    expect(trigger.meta.image_kinds).toEqual(['sticker'])
    const attachments = trigger.meta.attachments as QqAttachmentRef[]
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.attachmentId).toBe('att-1')
    expect(h.fetched).toEqual(['https://example.invalid/a.png'])
    expect(h.saved[0]?.mediaType).toBe('image/png')
    expect(h.ingested).toHaveLength(1)
    expect(Buffer.from(h.ingested[0]!.buffer).equals(h.imageBytes)).toBe(true)

    const serialized = JSON.stringify(trigger)
    expect(serialized).not.toContain('example.invalid')
    expect(serialized).not.toContain(h.imageBytes.toString('base64'))
    h.close()
  })

  it('attaches and silently ingests an mface pure sticker (text empty)', async () => {
    const h = inboundRig()
    const receipt = await h.channel.handler(h.inbound('evt-mface-1', {
      content: { text: '', images: [imageItem({ kind: 'mface', sub_type: 0, summary: '[动画表情]' })] },
    }), { session_id: h.sessionId })
    expect(receipt.status).toBe('accepted')
    await Promise.resolve()

    const trigger = h.received[0]!
    expect(trigger.text).toBe('[表情包]')
    expect(trigger.meta.image_kinds).toEqual(['sticker'])
    expect((trigger.meta.attachments as QqAttachmentRef[])).toHaveLength(1)
    expect(h.ingested).toHaveLength(1)
    h.close()
  })

  it('attaches an ordinary sub_type 0 screenshot for the current turn but never auto-ingests it', async () => {
    const h = inboundRig()
    const receipt = await h.channel.handler(h.inbound('evt-shot-1', {
      content: { text: '这是工作截图', images: [imageItem({ kind: 'image', sub_type: 0 })] },
    }), { session_id: h.sessionId })
    expect(receipt.status).toBe('accepted')
    await Promise.resolve()

    const trigger = h.received[0]!
    expect(trigger.text).toBe('这是工作截图 [图片]')
    expect(trigger.meta.image_kinds).toEqual(['image'])
    expect((trigger.meta.attachments as QqAttachmentRef[])).toHaveLength(1)
    expect(h.saved).toHaveLength(1)
    expect(h.ingested).toEqual([])
    h.close()
  })

  it('keeps attachment refs and image kinds aligned when one saveImage call fails', async () => {
    const h = inboundRig({ failSaveAt: 1 })
    const receipt = await h.channel.handler(h.inbound('evt-partial-save', {
      content: {
        text: '看看这两张图',
        images: [
          imageItem({ kind: 'image', sub_type: 1, summary: '[动画表情]' }),
          imageItem({ kind: 'image', sub_type: 0, url: 'https://example.invalid/b.png', file: 'b.png' }),
        ],
      },
    }), { session_id: h.sessionId })
    expect(receipt.status).toBe('accepted')
    await Promise.resolve()

    const trigger = h.received[0]!
    expect(trigger.text).toBe('看看这两张图 [表情包][图片]')
    expect(trigger.meta.image_kinds).toEqual(['image'])
    const attachments = trigger.meta.attachments as QqAttachmentRef[]
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.attachmentId).toBe('att-1')
    expect(h.saved).toHaveLength(1)
    expect(h.ingested).toHaveLength(1)
    h.close()
  })

  it('rejects group inbound images before the ledger and never attaches or ingests them', async () => {
    const h = inboundRig()
    const receipt = await h.channel.handler(h.inbound('evt-group-image', {
      channel: 'group', conversation_id: '20001', event_key: 'qq:v1:90000:group:20001:evt-group-image',
      content: { text: '', images: [imageItem({ kind: 'image', sub_type: 1 })] },
      signals: { mentioned_bot: true, reply_to: null, injected: false, replayed: false },
    }), { session_id: h.sessionId })
    expect(receipt).toMatchObject({ status: 'rejected', code: 'GROUP_IMAGES_UNSUPPORTED' })
    await Promise.resolve()

    expect(h.received).toEqual([])
    expect(h.store.channelReceive.get('qq:v1:90000:group:20001:evt-group-image')).toBeUndefined()
    expect(h.fetched).toEqual([])
    expect(h.saved).toEqual([])
    expect(h.ingested).toEqual([])
    h.close()
  })
})
