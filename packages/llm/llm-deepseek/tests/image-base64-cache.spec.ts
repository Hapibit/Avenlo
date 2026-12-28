/** Shared image base64 LRU cache integration tests for DeepSeek Messages serialization. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import {
  clearImageBase64Cache,
  encodeImageBase64Cached,
  requestImageBase64CacheKey,
} from '@deepseek-ai/dsh-llm/message'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { resolveAdapterOptions } from '../src/config.ts'
import { serialize } from '../src/serialize.ts'
import { MODEL, options } from './helpers.ts'

const connection = resolveAdapterOptions({})

afterEach(() => {
  clearImageBase64Cache()
  vi.restoreAllMocks()
})

describe('DeepSeek Messages shared image base64 LRU cache', () => {
  const ref: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${'c'.repeat(64)}`),
    mediaType: 'image/png',
    width: 4,
    height: 4,
    bytes: 6,
  }
  const variantId = brandString<ImageVariantId>(`sha256:${'d'.repeat(64)}`)
  const imageBlock: ImageBlock = { type: 'image', attachment: ref }
  const access = () => ({ readonlyPath: '/workspace/shot.png' })

  function makeVersion(bytes: Uint8Array): RequestImageAttachment {
    return {
      attachment: ref,
      variantId,
      mediaType: 'image/png',
      bytes: bytes.byteLength,
      data: bytes,
      width: 4,
      height: 4,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    }
  }

  function makeHistory() {
    return [
      createAssistantMessage({
        content: [{ type: 'tool-call', id: brandString<ToolCallId>('img_call'), name: 'screenshot', arguments: '{}' }],
        source: { provider: 'deepseek-official', model: MODEL },
      }),
      createToolResultMessage({
        callId: brandString<ToolCallId>('img_call'),
        content: [imageBlock, imageBlock],
        isError: false,
      }),
    ]
  }

  it('hits the shared LRU cache across repeated turns with fresh Uint8Array copies and duplicate image blocks', () => {
    const expectedBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64')
    const history = makeHistory()

    const spy = vi.spyOn(Buffer, 'from')
    const turn1 = serialize(
      options({ model: MODEL }),
      connection,
      history,
      new Map([[ref.attachmentId, makeVersion(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a))]]),
      access,
    )
    const turn2 = serialize(
      options({ model: MODEL }),
      connection,
      history,
      new Map([[ref.attachmentId, makeVersion(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a))]]),
      access,
    )

    // 4 inline image serializations across 2 turns with fresh buffers perform exactly 1 encode.
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(turn1)).toBe(JSON.stringify(turn2))

    const toolResult = turn1.messages[1]?.content[0]
    expect(toolResult?.type).toBe('tool_result')
    if (toolResult?.type === 'tool_result') {
      const encoded = toolResult.content.filter(
        (block): block is Extract<typeof block, { type: 'image' }> => block.type === 'image',
      )
      expect(encoded).toHaveLength(2)
      for (const block of encoded) {
        expect(block.source).toEqual({ type: 'base64', media_type: 'image/png', data: expectedBase64 })
      }
    }
  })

  it('reuses a base64 entry already populated in the shared @deepseek-ai/dsh-llm cache without re-encoding', () => {
    const raw = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a)
    const prePopulated = makeVersion(raw)
    const expected = encodeImageBase64Cached(raw, requestImageBase64CacheKey(ref, prePopulated))

    const spy = vi.spyOn(Buffer, 'from')
    const wire = serialize(
      options({ model: MODEL }),
      connection,
      makeHistory(),
      new Map([[ref.attachmentId, makeVersion(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a))]]),
      access,
    )

    expect(spy).toHaveBeenCalledTimes(0)
    const toolResult = wire.messages[1]?.content[0]
    expect(toolResult?.type).toBe('tool_result')
    if (toolResult?.type === 'tool_result') {
      const imagePart = toolResult.content.find(
        (block): block is Extract<typeof block, { type: 'image' }> => block.type === 'image',
      )
      expect(imagePart?.source).toEqual({ type: 'base64', media_type: 'image/png', data: expected })
    }
  })
})
