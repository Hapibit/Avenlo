/** KV-cache wire canonicalization and WeakMap base64 image cache stability tests. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { resolveAdapterOptions } from '../src/config.ts'
import {
  canonicalizeWireValue,
  createBase64ImageCache,
  encodeImageBase64Cached,
  MAX_BASE64_LRU_BYTES,
  MAX_BASE64_LRU_ENTRIES,
  serialize,
} from '../src/serialize.ts'
import { MODEL, options, user } from './helpers.ts'

const connection = resolveAdapterOptions({})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DeepSeek wire canonicalization for KV-cache prefix stability', () => {
  it('serializes differently key-ordered tool_use arguments and tool input_schemas to byte-identical JSON', () => {
    const toolAOrder1 = {
      name: 'query_records',
      description: 'Query filtered records',
      parameters: {
        type: 'object',
        required: ['filter', 'limit'],
        additionalProperties: false,
        properties: {
          limit: { maximum: 100, minimum: 1, type: 'integer' },
          filter: {
            type: 'object',
            properties: {
              z_tag: { type: 'string', enum: ['b', 'a'] },
              a_owner: { minLength: 1, type: 'string' },
            },
            required: ['a_owner'],
          },
        },
      },
    }
    const toolAOrder2 = {
      name: 'query_records',
      description: 'Query filtered records',
      parameters: {
        additionalProperties: false,
        properties: {
          filter: {
            required: ['a_owner'],
            properties: {
              a_owner: { type: 'string', minLength: 1 },
              z_tag: { enum: ['b', 'a'], type: 'string' },
            },
            type: 'object',
          },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['filter', 'limit'],
        type: 'object',
      },
    }
    const toolBOrder1 = {
      name: 'alpha_tool',
      description: 'Appears second to confirm tool array order is preserved',
      parameters: { properties: { z: { type: 'boolean' }, a: { type: 'string' } }, type: 'object' },
    }
    const toolBOrder2 = {
      name: 'alpha_tool',
      description: 'Appears second to confirm tool array order is preserved',
      parameters: { type: 'object', properties: { a: { type: 'string' }, z: { type: 'boolean' } } },
    }

    const args1 = JSON.stringify({
      limit: 20,
      filter: { z_tag: 'b', a_owner: 'alice', nested: [{ b: 2, a: 1 }, { d: 4, c: 3 }] },
    })
    const args2 = JSON.stringify({
      filter: { nested: [{ a: 1, b: 2 }, { c: 3, d: 4 }], a_owner: 'alice', z_tag: 'b' },
      limit: 20,
    })

    const makeHistory = (rawArgs: string) => [
      user('search records'),
      createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'query_records', arguments: rawArgs }],
        source: { provider: 'deepseek-official', model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('call_1'),
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    ]

    const history1 = makeHistory(args1)
    const history2 = makeHistory(args2)

    const wire1 = serialize(
      options({ messages: history1, tools: [toolAOrder1, toolBOrder1] }),
      connection,
      history1,
      new Map(),
      () => undefined,
    )
    const wire2 = serialize(
      options({ messages: history2, tools: [toolAOrder2, toolBOrder2] }),
      connection,
      history2,
      new Map(),
      () => undefined,
    )

    expect(JSON.stringify(wire1)).toBe(JSON.stringify(wire2))
    // Tool declaration array order MUST remain exactly as supplied by options.tools.
    expect(wire1.tools?.map(tool => tool.name)).toEqual(['query_records', 'alpha_tool'])
    expect(Object.keys(wire1.tools?.[0]?.input_schema ?? {})).toEqual([
      'additionalProperties',
      'properties',
      'required',
      'type',
    ])
    const assistantBlock = wire1.messages[1]?.content[0]
    expect(assistantBlock?.type).toBe('tool_use')
    if (assistantBlock?.type === 'tool_use') {
      expect(Object.keys(assistantBlock.input)).toEqual(['filter', 'limit'])
    }
  })

  it('canonicalizes plain objects recursively while preserving arrays, primitives, non-plain objects, DAGs, and cycles safely', () => {
    const shared = { z: 1, a: 2 }
    const createdAt = new Date('2026-07-01T12:00:00.000Z')
    const pattern = /abc/gi
    const bytes = Uint8Array.of(7, 8, 9)
    const input = {
      zeta: [shared, { y: true, x: null }],
      alpha: shared,
      date: createdAt,
      regex: pattern,
      bytes,
      num: 42,
      flag: false,
      text: 'hi',
    }

    const result = canonicalizeWireValue(input) as Record<string, unknown>
    expect(Object.keys(result)).toEqual(['alpha', 'bytes', 'date', 'flag', 'num', 'regex', 'text', 'zeta'])
    // Original object key order is untouched (pure / non-mutating).
    expect(Object.keys(input)).toEqual(['zeta', 'alpha', 'date', 'regex', 'bytes', 'num', 'flag', 'text'])
    // Non-plain objects are preserved verbatim instead of collapsing to {}.
    expect(result.date).toBe(createdAt)
    expect(result.regex).toBe(pattern)
    expect(result.bytes).toBe(bytes)
    // Shared non-cyclic DAG nodes are sorted at every occurrence.
    expect(Object.keys(result.alpha as Record<string, unknown>)).toEqual(['a', 'z'])
    const zeta = result.zeta as Record<string, unknown>[]
    expect(Object.keys(zeta[0] ?? {})).toEqual(['a', 'z'])
    expect(Object.keys(zeta[1] ?? {})).toEqual(['x', 'y'])

    // Cyclic objects and cyclic arrays terminate cleanly without RangeError.
    const cyclicObj: Record<string, unknown> = { b: 1 }
    cyclicObj.a = cyclicObj
    const canonicalCyclicObj = canonicalizeWireValue(cyclicObj) as Record<string, unknown>
    expect(Object.keys(canonicalCyclicObj)).toEqual(['a', 'b'])
    expect(canonicalCyclicObj.a).toBe(cyclicObj)

    const cyclicArr: unknown[] = [{ b: 2, a: 1 }]
    cyclicArr.push(cyclicArr)
    const canonicalCyclicArr = canonicalizeWireValue(cyclicArr)
    expect(Array.isArray(canonicalCyclicArr)).toBe(true)
    if (Array.isArray(canonicalCyclicArr)) {
      expect(Object.keys(canonicalCyclicArr[0] as Record<string, unknown>)).toEqual(['a', 'b'])
      expect(canonicalCyclicArr[1]).toBe(cyclicArr)
    }

    // Own __proto__ key from parsed JSON is preserved without mutating prototypes.
    const protoPayload: unknown = JSON.parse('{"__proto__":{"z":1,"a":2},"b":3}')
    const canonicalProto = canonicalizeWireValue(protoPayload) as Record<string, unknown>
    expect(Object.getPrototypeOf(canonicalProto)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(canonicalProto, '__proto__')).toBe(true)
    expect(Object.keys(canonicalProto)).toEqual(['__proto__', 'b'])
    expect(Object.keys(canonicalProto['__proto__'] as Record<string, unknown>)).toEqual(['a', 'z'])
  })
})

describe('DeepSeek inline base64 image WeakMap cache', () => {
  const ref: ImageAttachmentRef = {
    attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
    mediaType: 'image/png',
    width: 2,
    height: 2,
    bytes: 6,
  }
  const imageBlock: ImageBlock = { type: 'image', attachment: ref }
  const access = () => ({ readonlyPath: '/workspace/shot.png' })
  const visionModel = 'deepseek-flash'

  it('hits the WeakMap base64 cache across repeated serialize() turns and duplicate references in one turn', () => {
    const rawBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a)
    const expectedBase64 = Buffer.from(rawBytes).toString('base64')
    const version: RequestImageAttachment = {
      attachment: ref,
      variantId: ImageVariantId(`sha256:${'d'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: rawBytes.byteLength,
      data: rawBytes,
      width: 2,
      height: 2,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    }
    const versions = new Map([[ref.attachmentId, version]])
    const history = [
      createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId('img_call'), name: 'screenshot', arguments: '{}' }],
        source: { provider: 'deepseek-official', model: visionModel },
      }),
      createToolResultMessage({
        callId: ToolCallId('img_call'),
        content: [imageBlock, imageBlock],
        isError: false,
      }),
    ]

    const bufferFromSpy = vi.spyOn(Buffer, 'from')

    const firstWire = serialize(options({ model: visionModel }), connection, history, versions, access)
    const secondWire = serialize(options({ model: visionModel }), connection, history, versions, access)
    const thirdWire = serialize(options({ model: visionModel }), connection, history, versions, access)

    // Six total image serializations (2 per turn x 3 turns) perform exactly ONE base64 encode.
    expect(bufferFromSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(firstWire)).toBe(JSON.stringify(secondWire))
    expect(JSON.stringify(secondWire)).toBe(JSON.stringify(thirdWire))

    const toolResult = firstWire.messages[1]?.content[0]
    expect(toolResult?.type).toBe('tool_result')
    if (toolResult?.type === 'tool_result') {
      const encodedBlocks = toolResult.content.filter(
        (block): block is Extract<typeof block, { type: 'image' }> => block.type === 'image',
      )
      expect(encodedBlocks).toHaveLength(2)
      for (const encodedBlock of encodedBlocks) {
        expect(encodedBlock.source).toEqual({
          type: 'base64',
          media_type: 'image/png',
          data: expectedBase64,
        })
      }
    }
  })

  it('respects subarray byteOffset/byteLength, distinct Uint8Array instances, and the 20 MiB guard', () => {
    const parent = Uint8Array.of(0xff, 1, 2, 3, 4, 5, 0xee)
    const viewA = parent.subarray(1, 4)
    const viewB = parent.subarray(3, 6)
    const expectedA = Buffer.from([1, 2, 3]).toString('base64')
    const expectedB = Buffer.from([3, 4, 5]).toString('base64')

    const spy = vi.spyOn(Buffer, 'from')
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(spy).toHaveBeenCalledTimes(1)

    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(spy).toHaveBeenCalledTimes(2)

    // Oversized (> 20 MiB) payload still encodes accurately without pinning a WeakMap entry.
    const oversized = new Uint8Array(20 * 1024 * 1024 + 1)
    oversized[0] = 0x41
    oversized[oversized.length - 1] = 0x5a
    const firstHuge = encodeImageBase64Cached(oversized)
    const secondHuge = encodeImageBase64Cached(oversized)
    expect(firstHuge).toBe(secondHuge)
    expect(firstHuge.startsWith('QQAA')).toBe(true)
    expect(spy).toHaveBeenCalledTimes(4)
  })

  it('hits the keyed LRU cache across distinct Uint8Array copies on repeated serialize() turns and evicts by entries and bytes', () => {
    expect(MAX_BASE64_LRU_ENTRIES).toBe(64)
    expect(MAX_BASE64_LRU_BYTES).toBe(48 * 1024 * 1024)

    const freshRef: ImageAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'5'.repeat(64)}`),
      mediaType: 'image/png',
      width: 3,
      height: 3,
      bytes: 6,
    }
    const freshBlock: ImageBlock = { type: 'image', attachment: freshRef }
    const history = [
      createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId('img_fresh'), name: 'screenshot', arguments: '{}' }],
        source: { provider: 'deepseek-official', model: visionModel },
      }),
      createToolResultMessage({
        callId: ToolCallId('img_fresh'),
        content: [freshBlock],
        isError: false,
      }),
    ]
    const makeFreshVersionMap = (): Map<ImageAttachmentRef['attachmentId'], RequestImageAttachment> => {
      const freshBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a)
      return new Map([[freshRef.attachmentId, {
        attachment: freshRef,
        variantId: ImageVariantId(`sha256:${'6'.repeat(64)}`),
        mediaType: 'image/png',
        bytes: freshBytes.byteLength,
        data: freshBytes,
        width: 3,
        height: 3,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      }]])
    }

    const spy = vi.spyOn(Buffer, 'from')
    const turn1 = serialize(options({ model: visionModel }), connection, history, makeFreshVersionMap(), access)
    const turn2 = serialize(options({ model: visionModel }), connection, history, makeFreshVersionMap(), access)
    const turn3 = serialize(options({ model: visionModel }), connection, history, makeFreshVersionMap(), access)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(turn1)).toBe(JSON.stringify(turn2))
    expect(JSON.stringify(turn2)).toBe(JSON.stringify(turn3))

    // Bounded LRU eviction by entry count, byte budget, WeakMap reuse, oversized bypass, and clear().
    const bounded = createBase64ImageCache(2, 8)
    const a = Uint8Array.of(1, 2, 3)
    const b = Uint8Array.of(4, 5, 6)
    const c = Uint8Array.of(7, 8, 9)
    const d = Uint8Array.of(10, 11, 12, 13, 14, 15)
    const oversizedForBudget = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9)

    spy.mockClear()
    const encA = bounded.encode(a)
    expect(bounded.encode(a, 'k1')).toBe(encA)
    expect(spy).toHaveBeenCalledTimes(1)

    bounded.encode(b, 'k2')
    expect(bounded.size).toBe(2)
    expect(bounded.totalBytes).toBe(8)

    // Refresh k1 so inserting k3 evicts k2.
    spy.mockClear()
    expect(bounded.encode(new Uint8Array(a), 'k1')).toBe(encA)
    expect(spy).toHaveBeenCalledTimes(0)
    bounded.encode(c, 'k3')
    expect(bounded.size).toBe(2)

    // Byte-budget eviction clears existing entries for 8-byte k4.
    bounded.encode(d, 'k4')
    expect(bounded.size).toBe(1)
    expect(bounded.totalBytes).toBe(8)

    // Larger than maxBytes skips LRU insertion without evicting k4.
    expect(bounded.encode(oversizedForBudget, 'k-huge').length).toBe(12)
    expect(bounded.size).toBe(1)

    // Empty key uses WeakMap fallback; clear() empties LRU; maxEntries=0 skips LRU.
    const emptyKeyBuf = Uint8Array.of(3, 2, 1)
    spy.mockClear()
    expect(bounded.encode(emptyKeyBuf, '')).toBe(bounded.encode(emptyKeyBuf, ''))
    expect(spy).toHaveBeenCalledTimes(1)

    bounded.clear()
    expect(bounded.size).toBe(0)
    expect(bounded.totalBytes).toBe(0)

    const disabled = createBase64ImageCache(0, 64)
    expect(disabled.encode(a, 'k0')).toBe(encA)
    expect(disabled.size).toBe(0)
    expect(disabled.totalBytes).toBe(0)
  })
})
