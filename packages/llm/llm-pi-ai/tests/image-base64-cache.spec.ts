/** Cross-adapter shared image base64 LRU cache tests between `llm-pi-ai` and `llm-deepseek`. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import AttachmentStore from '@deepseek-ai/dsh-attachment'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock } from '@deepseek-ai/dsh-llm'
import { clearImageBase64Cache } from '@deepseek-ai/dsh-llm/message'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { toPiContext } from '../src/context.ts'

afterEach(() => {
  clearImageBase64Cache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const EXPECTED_BASE64 = Buffer.from(PNG_BYTES).toString('base64')

const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: brandString<AttachmentId>(`sha256:${'e'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: PNG_BYTES.length,
  width: 8,
  height: 8,
}
const VARIANT_ID = brandString<ImageVariantId>(`sha256:${'f'.repeat(64)}`)
const IMAGE_BLOCK: ImageBlock = { type: 'image', attachment: IMAGE_REF }

function makeFreshVersion(): RequestImageAttachment {
  const freshCopy = Uint8Array.from(PNG_BYTES)
  return {
    attachment: IMAGE_REF,
    variantId: VARIANT_ID,
    mediaType: 'image/png',
    bytes: freshCopy.byteLength,
    data: freshCopy,
    width: 8,
    height: 8,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: true,
  }
}

function createStubAttachmentStore(): AttachmentStore {
  class StubAttachmentStore extends AttachmentStore {
    get imageLimits(): never { throw new Error('unexpected imageLimits') }
    validateImage(): never { throw new Error('unexpected validateImage') }
    saveImage(): never { throw new Error('unexpected saveImage') }
    readImage(): never { throw new Error('unexpected readImage') }
    override readImageRequest = async (): Promise<RequestImageAttachment> => makeFreshVersion()
  }
  return new StubAttachmentStore(new Context())
}

function makeDeepSeekAdapter(attachments: AttachmentStore): DeepSeekAdapter {
  const config = resolveAdapterOptions({
    baseURL: 'http://127.0.0.1:1/anthropic',
    models: [{ id: 'deepseek-vision', inputModalities: ['text', 'image'] }],
  })
  return new DeepSeekAdapter({
    options: () => config,
    resolveAuth: () => Promise.resolve({ headers: { 'x-api-key': 'test-key' } }),
    resolveUserId: () => brandString<AnonymousUserId>('cross-adapter-user'),
    resolveAttachments: () => attachments,
    resolveImageAccess: () => undefined,
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  })
}

function sseEndResponse(): Response {
  const body = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","model":"deepseek-vision","usage":{"input_tokens":1,"output_tokens":1}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('cross-adapter shared image base64 LRU cache (llm-pi-ai <-> llm-deepseek)', () => {
  it('reuses cached base64 across repeated toPiContext turns with fresh buffers', async () => {
    const attachments = createStubAttachmentStore()
    const request: GenerateOptions = {
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({ content: [IMAGE_BLOCK], source: { kind: 'user' } })],
    }

    const spy = vi.spyOn(Buffer, 'from')
    const first = await toPiContext(request, { attachments, resolveImageAccess: () => undefined })
    const second = await toPiContext(request, { attachments, resolveImageAccess: () => undefined })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(first).toEqual(second)
    const userMsg = first.messages[0]
    expect(userMsg?.role).toBe('user')
    if (userMsg?.role === 'user' && Array.isArray(userMsg.content)) {
      const imagePart = userMsg.content.find(part => part.type === 'image')
      expect(imagePart).toEqual({ type: 'image', data: EXPECTED_BASE64, mimeType: 'image/png' })
    }
  })

  it('hits the shared LRU cache when switching from llm-pi-ai to llm-deepseek and back', async () => {
    const attachments = createStubAttachmentStore()
    const capturedBodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (typeof init?.body === 'string') capturedBodies.push(init.body)
      return sseEndResponse()
    }))

    const userMsg = createUserMessage({ content: [IMAGE_BLOCK], source: { kind: 'user' } })
    const piRequest: GenerateOptions = { provider: 'openai', model: 'gpt-4.1', messages: [userMsg] }
    const deepSeekRequest: GenerateOptions = { provider: 'deepseek-official', model: 'deepseek-vision', messages: [userMsg] }
    const deepSeekAdapter = makeDeepSeekAdapter(attachments)

    // Direction 1: llm-pi-ai encodes once -> llm-deepseek reuses cached base64 with 0 additional base64 encodes.
    const toStringSpy = vi.spyOn(Buffer.prototype, 'toString')
    const base64EncodeCount = (): number => toStringSpy.mock.calls.filter(([encoding]) => encoding === 'base64').length

    await toPiContext(piRequest, { attachments, resolveImageAccess: () => undefined })
    expect(base64EncodeCount()).toBe(1)

    for await (const _chunk of deepSeekAdapter.stream(deepSeekRequest)) {
      // Drain stream
    }
    expect(base64EncodeCount()).toBe(1)
    expect(capturedBodies[0]).toContain(`"data":"${EXPECTED_BASE64}"`)

    // Direction 2: clear cache -> llm-deepseek encodes once -> llm-pi-ai reuses cached base64 with 0 additional base64 encodes.
    clearImageBase64Cache()
    toStringSpy.mockClear()

    for await (const _chunk of deepSeekAdapter.stream(deepSeekRequest)) {
      // Drain stream
    }
    expect(base64EncodeCount()).toBe(1)

    const piContext = await toPiContext(piRequest, { attachments, resolveImageAccess: () => undefined })
    expect(base64EncodeCount()).toBe(1)
    const msg = piContext.messages[0]
    expect(msg?.role).toBe('user')
    if (msg?.role === 'user' && Array.isArray(msg.content)) {
      expect(msg.content.find(part => part.type === 'image')).toEqual({
        type: 'image',
        data: EXPECTED_BASE64,
        mimeType: 'image/png',
      })
    }
  })
})
