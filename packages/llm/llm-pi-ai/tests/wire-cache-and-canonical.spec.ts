/** KV-cache canonicalization and zero-copy WeakMap base64 image cache tests for llm-pi-ai. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage as PiAssistantMessage } from '@earendil-works/pi-ai'
import {
  canonicalizePiValue as canonicalizeFromCanonical,
  createBase64ImageCache,
  encodeImageBase64Cached as encodeFromCanonical,
  MAX_BASE64_LRU_BYTES,
  MAX_BASE64_LRU_ENTRIES,
  MAX_CACHED_BASE64_IMAGE_BYTES,
} from '../src/canonical.ts'
import { toPiContext } from '../src/context.ts'
import type { PiImageRequestContext } from '../src/context.ts'
import { canonicalizePiValue, encodeImageBase64Cached } from '../src/index.ts'
import { toPiReplayState } from '../src/replay.ts'

class StaticRequestImageStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 25 * 1024 * 1024,
    maxImagesPerMessage: 10,
    maxMessageImageBytes: 50 * 1024 * 1024,
    maxImagePixels: 4_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png'],
  }

  private readonly version: RequestImageAttachment

  constructor(ctx: Context, version: RequestImageAttachment) {
    super(ctx)
    this.version = version
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.resolve()
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('unused in test'))
  }

  readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.reject(new Error('unused in test'))
  }

  override readImageRequest(
    _ref: ImageAttachmentRef,
    _target: ImageRequestTarget,
    _signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    return Promise.resolve(this.version)
  }
}

class FreshBufferRequestImageStore extends StaticRequestImageStore {
  private readonly template: RequestImageAttachment

  constructor(ctx: Context, template: RequestImageAttachment) {
    super(ctx, template)
    this.template = template
  }

  override readImageRequest(
    _ref: ImageAttachmentRef,
    _target: ImageRequestTarget,
    _signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    return Promise.resolve({
      ...this.template,
      data: new Uint8Array(this.template.data),
    })
  }
}

class CustomWrapper {
  readonly tag: string

  constructor(tag: string) {
    this.tag = tag
  }
}

function emptyUsage(): PiAssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('pi-ai KV-cache canonicalization', () => {
  it('canonicalizes scrambled tool schemas in both initial tools and developer tool-addition updates', () => {
    const queryOrder1: ToolSchema = {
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
    const queryOrder2: ToolSchema = {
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
    const secondOrder1: ToolSchema = {
      name: 'alpha_tool',
      description: 'Appears second to confirm tool array order is preserved',
      parameters: { properties: { z: { type: 'boolean' }, a: { type: 'string' } }, type: 'object' },
    }
    const secondOrder2: ToolSchema = {
      name: 'alpha_tool',
      description: 'Appears second to confirm tool array order is preserved',
      parameters: { type: 'object', properties: { a: { type: 'string' }, z: { type: 'boolean' } } },
    }
    const deferredOrder1: ToolSchema = {
      name: 'deferred_search',
      description: 'Activated via developer tool-addition',
      deferLoading: true,
      parameters: {
        type: 'object',
        properties: {
          options: {
            type: 'object',
            properties: { z_sort: { type: 'string' }, a_case: { type: 'boolean' } },
          },
          query: { minLength: 1, type: 'string' },
        },
        required: ['query'],
      },
    }
    const deferredOrder2: ToolSchema = {
      name: 'deferred_search',
      description: 'Activated via developer tool-addition',
      deferLoading: true,
      parameters: {
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1 },
          options: {
            properties: { a_case: { type: 'boolean' }, z_sort: { type: 'string' } },
            type: 'object',
          },
        },
        type: 'object',
      },
    }

    const developerUpdate = createDeveloperMessage({
      source: { kind: 'tool-registry' },
      content: [
        { type: 'text', text: 'Activated deferred tool.' },
        { type: 'tool-addition', toolName: 'deferred_search' },
      ],
    })
    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run search' }] }),
      developerUpdate,
    ]

    const context1 = toPiContext({
      provider: 'openai',
      model: 'gpt-5',
      messages,
      tools: [queryOrder1, secondOrder1, deferredOrder1],
    })
    const context2 = toPiContext({
      provider: 'openai',
      model: 'gpt-5',
      messages,
      tools: [queryOrder2, secondOrder2, deferredOrder2],
    })

    expect(JSON.stringify(context1)).toBe(JSON.stringify(context2))
    // Tool array order MUST remain exactly as declared in options.tools.
    expect(context1.tools?.map(tool => tool.name)).toEqual(['query_records', 'alpha_tool'])
    expect(Object.keys(context1.tools?.[0]?.parameters ?? {})).toEqual([
      'additionalProperties',
      'properties',
      'required',
      'type',
    ])

    const devSystemMessage = context1.messages[1]
    expect(devSystemMessage?.role).toBe('system')
    if (devSystemMessage?.role === 'system') {
      const addedTool = devSystemMessage.toolsAdded?.[0]
      expect(addedTool?.name).toBe('deferred_search')
      const addedParams: Record<string, unknown> = Object.fromEntries(Object.entries(addedTool?.parameters ?? {}))
      expect(Object.keys(addedParams)).toEqual(['properties', 'required', 'type'])
      const nestedProperties = Object.fromEntries(
        Object.entries(addedParams['properties'] as object),
      )
      expect(Object.keys(nestedProperties)).toEqual(['options', 'query'])
      const optionProps = Object.fromEntries(
        Object.entries(Object.fromEntries(Object.entries(nestedProperties['options'] as object))['properties'] as object),
      )
      expect(Object.keys(optionProps)).toEqual(['a_case', 'z_sort'])
    }
  })

  it('canonicalizes scrambled nested tool-call arguments for both foreign and same-model replayed assistants', () => {
    const args1 = JSON.stringify({
      limit: 25,
      filter: {
        z_tag: 'urgent',
        a_owner: 'alice',
        nested: [{ b: 2, a: 1 }, { d: 4, c: 3 }],
      },
    })
    const args2 = JSON.stringify({
      filter: {
        nested: [{ a: 1, b: 2 }, { c: 3, d: 4 }],
        a_owner: 'alice',
        z_tag: 'urgent',
      },
      limit: 25,
    })

    const makeForeignRequest = (rawArgs: string): GenerateOptions => ({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'find items' }] }),
        createAssistantMessage({
          source: { provider: 'openai', model: 'gpt-5' },
          content: [{ type: 'tool-call', id: ToolCallId('call_foreign'), name: 'query_records', arguments: rawArgs }],
        }),
        createToolResultMessage({
          callId: ToolCallId('call_foreign'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      ],
    })

    const foreignCtx1 = toPiContext(makeForeignRequest(args1))
    const foreignCtx2 = toPiContext(makeForeignRequest(args2))
    expect(JSON.stringify(foreignCtx1)).toBe(JSON.stringify(foreignCtx2))
    const foreignAssistant = foreignCtx1.messages[1]
    expect(foreignAssistant?.role).toBe('assistant')
    if (foreignAssistant?.role === 'assistant') {
      expect(foreignAssistant.api).toBe('dsh-foreign')
      const block = foreignAssistant.content[0]
      expect(block?.type).toBe('toolCall')
      if (block?.type === 'toolCall') {
        expect(Object.keys(block.arguments)).toEqual(['filter', 'limit'])
        expect(Object.keys(block.arguments['filter'] as Record<string, unknown>)).toEqual(['a_owner', 'nested', 'z_tag'])
      }
    }

    const replayState = toPiReplayState({
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      stopReason: 'toolUse',
      usage: emptyUsage(),
      timestamp: 0,
      content: [{
        type: 'toolCall',
        id: 'call_replay',
        name: 'query_records',
        arguments: { limit: 25 },
        thoughtSignature: 'sig_tool',
        namespace: 'records',
      }],
    })

    const makeReplayedRequest = (rawArgs: string): GenerateOptions => ({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'find items' }] }),
        createAssistantMessage({
          source: { provider: 'anthropic', model: 'claude-sonnet-4-5', replayState },
          content: [{ type: 'tool-call', id: ToolCallId('call_replay'), name: 'query_records', arguments: rawArgs }],
        }),
        createToolResultMessage({
          callId: ToolCallId('call_replay'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      ],
    })

    const onDegrade = vi.fn()
    const replayedCtx1 = toPiContext(makeReplayedRequest(args1), undefined, onDegrade)
    const replayedCtx2 = toPiContext(makeReplayedRequest(args2), undefined, onDegrade)
    expect(onDegrade).not.toHaveBeenCalled()
    expect(JSON.stringify(replayedCtx1)).toBe(JSON.stringify(replayedCtx2))

    const replayedAssistant = replayedCtx1.messages[1]
    expect(replayedAssistant?.role).toBe('assistant')
    if (replayedAssistant?.role === 'assistant') {
      expect(replayedAssistant.api).toBe('anthropic-messages')
      const block = replayedAssistant.content[0]
      expect(block?.type).toBe('toolCall')
      if (block?.type === 'toolCall') {
        expect(block.thoughtSignature).toBe('sig_tool')
        expect(block.namespace).toBe('records')
        expect(Object.keys(block.arguments)).toEqual(['filter', 'limit'])
        expect(Object.keys(block.arguments['filter'] as Record<string, unknown>)).toEqual(['a_owner', 'nested', 'z_tag'])
      }
    }

    // Malformed or non-object tool-call argument payloads fall back cleanly to {}.
    for (const invalidRaw of ['{bad-json', '[1,2,3]', '"text"', '42', 'null']) {
      const ctx = toPiContext(makeForeignRequest(invalidRaw))
      const msg = ctx.messages[1]
      if (msg?.role === 'assistant' && msg.content[0]?.type === 'toolCall') {
        expect(msg.content[0].arguments).toEqual({})
      } else {
        throw new Error('expected assistant toolCall block')
      }
    }
  })

  it('canonicalizePiValue preserves arrays, primitives, null, non-plain objects, __proto__ safety, non-mutation, and cycles', () => {
    expect(canonicalizePiValue).toBe(canonicalizeFromCanonical)
    expect(encodeImageBase64Cached).toBe(encodeFromCanonical)

    expect(canonicalizePiValue(null)).toBeNull()
    expect(canonicalizePiValue(undefined)).toBeUndefined()
    expect(canonicalizePiValue(42)).toBe(42)
    expect(canonicalizePiValue(true)).toBe(true)
    expect(canonicalizePiValue('hello')).toBe('hello')

    const shared = { z: 1, a: 2 }
    const createdAt = new Date('2026-07-01T12:00:00.000Z')
    const pattern = /abc/gi
    const bytes = Uint8Array.of(7, 8, 9)
    const custom = new CustomWrapper('keep')
    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto['b'] = 2
    nullProto['a'] = 1

    const input = {
      zeta: [shared, { y: true, x: null }],
      alpha: shared,
      nullProto,
      date: createdAt,
      regex: pattern,
      bytes,
      custom,
      num: 42,
      flag: false,
      text: 'hi',
    }

    const result = canonicalizePiValue(input) as Record<string, unknown>
    expect(Object.keys(result)).toEqual([
      'alpha',
      'bytes',
      'custom',
      'date',
      'flag',
      'nullProto',
      'num',
      'regex',
      'text',
      'zeta',
    ])
    // Original object key order is untouched (non-mutating).
    expect(Object.keys(input)).toEqual([
      'zeta',
      'alpha',
      'nullProto',
      'date',
      'regex',
      'bytes',
      'custom',
      'num',
      'flag',
      'text',
    ])
    expect(Object.keys(shared)).toEqual(['z', 'a'])

    // Non-plain objects keep their original identity instead of flattening to {}.
    expect(result['date']).toBe(createdAt)
    expect(result['regex']).toBe(pattern)
    expect(result['bytes']).toBe(bytes)
    expect(result['custom']).toBe(custom)

    // Null-prototype plain objects and shared DAG nodes are canonicalized everywhere.
    expect(Object.keys(result['nullProto'] as Record<string, unknown>)).toEqual(['a', 'b'])
    expect(Object.keys(result['alpha'] as Record<string, unknown>)).toEqual(['a', 'z'])
    const zeta = result['zeta'] as Record<string, unknown>[]
    expect(Object.keys(zeta[0] ?? {})).toEqual(['a', 'z'])
    expect(Object.keys(zeta[1] ?? {})).toEqual(['x', 'y'])

    // Own __proto__ key from parsed JSON is preserved without mutating prototypes.
    const protoPayload: unknown = JSON.parse('{"__proto__":{"z":1,"a":2},"b":3}')
    const canonicalProto = canonicalizePiValue(protoPayload) as Record<string, unknown>
    expect(Object.getPrototypeOf(canonicalProto)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(canonicalProto, '__proto__')).toBe(true)
    expect(Object.keys(canonicalProto)).toEqual(['__proto__', 'b'])
    expect(Object.keys(canonicalProto['__proto__'] as Record<string, unknown>)).toEqual(['a', 'z'])

    // Cyclic objects, cyclic arrays, and mutual cycles terminate cleanly without throwing.
    const cyclicObj: Record<string, unknown> = { b: 1 }
    cyclicObj['a'] = cyclicObj
    const canonicalCyclicObj = canonicalizePiValue(cyclicObj) as Record<string, unknown>
    expect(Object.keys(canonicalCyclicObj)).toEqual(['a', 'b'])
    expect(canonicalCyclicObj['a']).toBe(cyclicObj)

    const cyclicArr: unknown[] = [{ b: 2, a: 1 }]
    cyclicArr.push(cyclicArr)
    const canonicalCyclicArr = canonicalizePiValue(cyclicArr)
    expect(Array.isArray(canonicalCyclicArr)).toBe(true)
    if (Array.isArray(canonicalCyclicArr)) {
      expect(Object.keys(canonicalCyclicArr[0] as Record<string, unknown>)).toEqual(['a', 'b'])
      expect(canonicalCyclicArr[1]).toBe(cyclicArr)
    }

    const mutualObj: Record<string, unknown> = { z: 1 }
    const mutualArr: unknown[] = [mutualObj]
    mutualObj['a'] = mutualArr
    const canonicalMutual = canonicalizePiValue(mutualObj) as Record<string, unknown>
    expect(Object.keys(canonicalMutual)).toEqual(['a', 'z'])
    expect((canonicalMutual['a'] as unknown[])[0]).toBe(mutualObj)
  })
})

describe('pi-ai zero-copy WeakMap base64 image cache', () => {
  it('encodes sliced Uint8Array views via zero-copy Buffer.from and caches repeated calls per instance', () => {
    const parent = Uint8Array.of(0xff, 1, 2, 3, 4, 5, 0xee)
    const viewA = parent.subarray(1, 4)
    const viewB = parent.subarray(3, 6)
    expect(viewA.byteOffset).toBe(1)
    expect(viewA.byteLength).toBeLessThan(viewA.buffer.byteLength)

    const expectedA = Buffer.from([1, 2, 3]).toString('base64')
    const expectedB = Buffer.from([3, 4, 5]).toString('base64')

    const spy = vi.spyOn(Buffer, 'from')
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenNthCalledWith(1, viewA.buffer, viewA.byteOffset, viewA.byteLength)

    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy).toHaveBeenNthCalledWith(2, viewB.buffer, viewB.byteOffset, viewB.byteLength)
  })

  it('handles payloads larger than the 20 MiB WeakMap cache threshold safely without caching', () => {
    expect(MAX_CACHED_BASE64_IMAGE_BYTES).toBe(20 * 1024 * 1024)
    const oversized = new Uint8Array(MAX_CACHED_BASE64_IMAGE_BYTES + 1)
    oversized[0] = 0x41
    oversized[oversized.length - 1] = 0x5a

    const spy = vi.spyOn(Buffer, 'from')
    const first = encodeImageBase64Cached(oversized)
    const second = encodeImageBase64Cached(oversized)

    expect(first).toBe(second)
    expect(first.startsWith('QQAA')).toBe(true)
    expect(first.endsWith('AABa')).toBe(true)
    expect(first.length).toBe((oversized.byteLength / 3) * 4)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('reuses the WeakMap base64 cache across toPiContext image turns and duplicate occurrences', async () => {
    const backing = Uint8Array.of(0xaa, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0xbb)
    const slicedBytes = backing.subarray(1, 7)
    const expectedBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64')

    const ref: ImageAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'e'.repeat(64)}`),
      mediaType: 'image/png',
      width: 2,
      height: 2,
      bytes: slicedBytes.byteLength,
    }
    const version: RequestImageAttachment = {
      attachment: ref,
      variantId: ImageVariantId(`sha256:${'f'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: slicedBytes.byteLength,
      data: slicedBytes,
      width: 2,
      height: 2,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    }

    const cordisCtx = new Context()
    const store = new StaticRequestImageStore(cordisCtx, version)
    const imageContext: PiImageRequestContext = {
      attachments: store,
      resolveImageAccess: () => ({ readonlyPath: '/workspace/shot.png' }),
    }
    const imageBlock: ImageBlock = { type: 'image', attachment: ref }
    const request: GenerateOptions = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [imageBlock, { type: 'text', text: 'inspect this screenshot' }],
        }),
        createAssistantMessage({
          source: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
          content: [{ type: 'tool-call', id: ToolCallId('img_call'), name: 'screenshot', arguments: '{}' }],
        }),
        createToolResultMessage({
          callId: ToolCallId('img_call'),
          content: [imageBlock, imageBlock],
          isError: false,
        }),
      ],
    }

    const spy = vi.spyOn(Buffer, 'from')
    const turn1 = await toPiContext(request, imageContext)
    const turn2 = await toPiContext(request, imageContext)
    const turn3 = await toPiContext(request, imageContext)

    // 9 image blocks serialized (3 per turn x 3 turns) perform exactly ONE zero-copy base64 encode.
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(slicedBytes.buffer, slicedBytes.byteOffset, slicedBytes.byteLength)
    expect(JSON.stringify(turn1)).toBe(JSON.stringify(turn2))
    expect(JSON.stringify(turn2)).toBe(JSON.stringify(turn3))

    const userMsg = turn1.messages[0]
    expect(userMsg?.role).toBe('user')
    if (userMsg?.role === 'user' && Array.isArray(userMsg.content)) {
      const images = userMsg.content.filter(block => block.type === 'image')
      expect(images).toEqual([{ type: 'image', data: expectedBase64, mimeType: 'image/png' }])
    } else {
      throw new Error('expected multipart user message with image')
    }

    const toolMsg = turn1.messages[2]
    expect(toolMsg?.role).toBe('toolResult')
    if (toolMsg?.role === 'toolResult') {
      const images = toolMsg.content.filter(block => block.type === 'image')
      expect(images).toEqual([
        { type: 'image', data: expectedBase64, mimeType: 'image/png' },
        { type: 'image', data: expectedBase64, mimeType: 'image/png' },
      ])
    } else {
      throw new Error('expected toolResult message with images')
    }
  })

  it('hits the keyed LRU cache across distinct Uint8Array allocations from fresh disk reads and bounds eviction by entries and bytes', async () => {
    expect(MAX_BASE64_LRU_ENTRIES).toBe(64)
    expect(MAX_BASE64_LRU_BYTES).toBe(48 * 1024 * 1024)

    // 1. Direct keyed lookup hits across distinct Uint8Array instances with the same cacheKey.
    const bytesCopyA = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a)
    const bytesCopyB = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a)
    const expected = Buffer.from(bytesCopyA).toString('base64')
    const directSpy = vi.spyOn(Buffer, 'from')
    const stableKey = 'sha256:variant-distinct-bufs|sha256:att-distinct-bufs|image/png|2x2|6'
    expect(encodeImageBase64Cached(bytesCopyA, stableKey)).toBe(expected)
    expect(encodeImageBase64Cached(bytesCopyB, stableKey)).toBe(expected)
    expect(directSpy).toHaveBeenCalledTimes(1)

    // Empty cacheKey falls back to GC-safe WeakMap behavior.
    const emptyKeyBuf = Uint8Array.of(9, 8, 7)
    const emptyExpected = Buffer.from(emptyKeyBuf).toString('base64')
    directSpy.mockClear()
    expect(encodeImageBase64Cached(emptyKeyBuf, '')).toBe(emptyExpected)
    expect(encodeImageBase64Cached(emptyKeyBuf, '')).toBe(emptyExpected)
    expect(directSpy).toHaveBeenCalledTimes(1)

    // 2. End-to-end toPiContext with a fresh Uint8Array allocated per turn (like LocalAttachmentStore.readImageRequest).
    const ref: ImageAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'1'.repeat(64)}`),
      mediaType: 'image/png',
      width: 4,
      height: 4,
      bytes: bytesCopyA.byteLength,
    }
    const version: RequestImageAttachment = {
      attachment: ref,
      variantId: ImageVariantId(`sha256:${'2'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: bytesCopyA.byteLength,
      data: bytesCopyA,
      width: 4,
      height: 4,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    }
    const cordisCtx = new Context()
    const freshStore = new FreshBufferRequestImageStore(cordisCtx, version)
    const imageContext: PiImageRequestContext = {
      attachments: freshStore,
      resolveImageAccess: () => ({ readonlyPath: '/workspace/fresh.png' }),
    }
    const request: GenerateOptions = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: ref }, { type: 'text', text: 'check turn' }],
        }),
      ],
    }

    directSpy.mockClear()
    const t1 = await toPiContext(request, imageContext)
    const t2 = await toPiContext(request, imageContext)
    const t3 = await toPiContext(request, imageContext)
    expect(directSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(t1)).toBe(JSON.stringify(t2))
    expect(JSON.stringify(t2)).toBe(JSON.stringify(t3))

    // 3. Bounded LRU eviction by entry count, LRU recency refresh, total byte budget, oversized bypass, and clear().
    const bounded = createBase64ImageCache(2, 8)
    const a = Uint8Array.of(1, 2, 3) // 4 base64 bytes
    const b = Uint8Array.of(4, 5, 6) // 4 base64 bytes
    const c = Uint8Array.of(7, 8, 9) // 4 base64 bytes
    const d = Uint8Array.of(10, 11, 12, 13, 14, 15) // 8 base64 bytes
    const tooLargeForBudget = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9) // 12 base64 bytes > 8

    // Pre-populate WeakMap for `a`, then keyed insert reuses WeakMap without re-encoding.
    directSpy.mockClear()
    const encA = bounded.encode(a)
    expect(directSpy).toHaveBeenCalledTimes(1)
    expect(bounded.encode(a, 'k1')).toBe(encA)
    expect(directSpy).toHaveBeenCalledTimes(1)

    bounded.encode(b, 'k2')
    expect(bounded.size).toBe(2)
    expect(bounded.totalBytes).toBe(8)

    // Refresh k1 as MRU; inserting k3 must evict k2 (LRU), keeping k1 & k3.
    directSpy.mockClear()
    expect(bounded.encode(new Uint8Array(a), 'k1')).toBe(encA)
    expect(directSpy).toHaveBeenCalledTimes(0)
    bounded.encode(c, 'k3')
    expect(bounded.size).toBe(2)
    expect(bounded.totalBytes).toBe(8)

    // k1 still hits on a fresh Uint8Array; k2 misses and re-encodes.
    directSpy.mockClear()
    bounded.encode(new Uint8Array(a), 'k1')
    expect(directSpy).toHaveBeenCalledTimes(0)
    bounded.encode(new Uint8Array(b), 'k2')
    expect(directSpy).toHaveBeenCalledTimes(1)

    // Byte-budget eviction: 8-byte entry evicts all prior entries to fit within maxBytes=8.
    bounded.encode(d, 'k4')
    expect(bounded.size).toBe(1)
    expect(bounded.totalBytes).toBe(8)

    // Entry larger than maxBytes bypasses LRU storage without evicting k4.
    const encHuge = bounded.encode(tooLargeForBudget, 'k-huge')
    expect(encHuge.length).toBe(12)
    expect(bounded.size).toBe(1)
    expect(bounded.totalBytes).toBe(8)

    // clear() resets size and totalBytes cleanly.
    bounded.clear()
    expect(bounded.size).toBe(0)
    expect(bounded.totalBytes).toBe(0)

    // Zero maxEntries disables LRU storage cleanly without throwing.
    const zeroEntries = createBase64ImageCache(0, 64)
    expect(zeroEntries.encode(a, 'k0')).toBe(encA)
    expect(zeroEntries.size).toBe(0)
    expect(zeroEntries.totalBytes).toBe(0)
  })
})
