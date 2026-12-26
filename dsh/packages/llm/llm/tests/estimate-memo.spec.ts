/** Unit tests for deep-frozen WeakMap memoization soundness and parity in {@link @deepseek-ai/dsh-llm}. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { deepFreeze, isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../src/message.ts'
import type { ContentBlock, RequestMessage, ToolCallId, ToolSchema } from '../src/types.ts'
import {
  BLOCK_OVERHEAD,
  ROLE_OVERHEAD,
  estimateContent,
  estimateMessage,
  estimateRequestInputTokens,
  estimateSystemMessage,
  estimateTextTokens,
  estimateToolSchemasTokens,
} from '../src/estimate.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

function makeSampleTools(): ToolSchema[] {
  return [
    {
      name: 'search_memory',
      description: '检索长期记忆并返回相关中文、日本語、한국어与 English 片段！',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '查询关键词 / keyword' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['query'],
      },
    },
    {
      name: 'inspect_file',
      description: 'Inspect source file metadata and AST outline.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
      },
    },
  ]
}

describe('deep-frozen WeakMap memoization parity and cache hits', () => {
  it('matches fresh uncached estimates bit-for-bit across tools, messages, content, and system prompts', () => {
    const freshTools = makeSampleTools()
    const frozenTools = deepFreeze(makeSampleTools())
    expect(isDeepFrozen(frozenTools)).toBe(true)

    const uncachedToolsTokens = estimateToolSchemasTokens(freshTools)
    expect(estimateToolSchemasTokens(frozenTools)).toBe(uncachedToolsTokens)
    expect(estimateToolSchemasTokens(frozenTools)).toBe(uncachedToolsTokens)
    expect(estimateToolSchemasTokens(undefined)).toBe(0)
    expect(estimateToolSchemasTokens(deepFreeze([]))).toBe(0)

    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'b'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 128,
      width: 64,
      height: 64,
    } as const
    const callId = brandString<ToolCallId>('call_memo_1')

    const makeBlocks = (): ContentBlock[] => [
      { type: 'text', text: 'Hello 世界，こんにちは、안녕하세요！cafe\u0301' },
      { type: 'reasoning', text: '逐步验证 ASCII、CJK、假名、谚文与全角符号。' },
      { type: 'tool-call', id: callId, name: 'search_memory', arguments: '{"query":"记忆缓存","limit":5}' },
      { type: 'image', attachment, offloaded: true },
      { type: 'tool-removal', toolName: 'legacy_tool' },
    ]
    const freshBlocks = makeBlocks()
    const frozenBlocks = deepFreeze(makeBlocks())
    expect(isDeepFrozen(frozenBlocks)).toBe(true)

    const uncachedBlocksTokens = estimateContent(freshBlocks)
    expect(estimateContent(frozenBlocks)).toBe(uncachedBlocksTokens)
    expect(estimateContent(frozenBlocks)).toBe(uncachedBlocksTokens)

    const frozenSystem = createSystemMessage('  你是一个严谨的工程助手。Keep outputs exact.  ')
    const freshSystem: Pick<RequestMessage, 'content'> = {
      content: [{ type: 'text', text: '  你是一个严谨的工程助手。Keep outputs exact.  ' }],
    }
    const uncachedSystemTokens = estimateSystemMessage(freshSystem)
    expect(estimateSystemMessage(frozenSystem)).toBe(uncachedSystemTokens)
    expect(estimateSystemMessage(frozenSystem)).toBe(uncachedSystemTokens)
    expect(estimateMessage(frozenSystem)).toBe(uncachedSystemTokens)

    const frozenUser = createUserMessage({
      content: makeBlocks(),
      source: { kind: 'user' },
    })
    const frozenAssistant = createAssistantMessage({
      content: [
        { type: 'reasoning', text: '检查缓存键边界。' },
        { type: 'text', text: 'WeakMap lookup hits in O(1).' },
        { type: 'tool-call', id: callId, name: 'search_memory', arguments: '{"query":"test"}' },
      ],
      source: { provider: 'mock', model: 'mock-model' },
    })
    const frozenTool = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: '{"ok":true,"summary":"核验通过"}' }],
      isError: false,
    })
    const frozenDeveloper = createDeveloperMessage({
      content: [{ type: 'tool-addition', toolName: 'search_memory' }],
      source: { kind: 'user' },
    })

    const frozenMessages: RequestMessage[] = [
      frozenSystem,
      frozenUser,
      frozenAssistant,
      frozenTool,
      frozenDeveloper,
    ]
    const freshMessages: RequestMessage[] = frozenMessages.map(msg => structuredClone(msg))

    for (let index = 0; index < frozenMessages.length; index++) {
      const frozenMsg = frozenMessages[index]
      const freshMsg = freshMessages[index]
      if (frozenMsg === undefined || freshMsg === undefined) continue
      const expected = estimateMessage(freshMsg)
      expect(estimateMessage(frozenMsg)).toBe(expected)
      expect(estimateMessage(frozenMsg)).toBe(expected)
    }

    const requestSystem = '  System prompt with 混合文本 and ASCII.  '
    const expectedTotal = estimateRequestInputTokens({
      system: requestSystem,
      messages: freshMessages,
      tools: freshTools,
    })
    expect(estimateRequestInputTokens({
      system: requestSystem,
      messages: frozenMessages,
      tools: frozenTools,
    })).toBe(expectedTotal)
    expect(estimateRequestInputTokens({
      system: requestSystem,
      messages: frozenMessages,
      tools: frozenTools,
    })).toBe(expectedTotal)
  })

  it('skips JSON serialization on repeat calls for deep-frozen tools, content, messages, and system messages', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')

    const frozenTools = deepFreeze(makeSampleTools())
    const firstTools = estimateToolSchemasTokens(frozenTools)
    expect(stringifySpy).toHaveBeenCalledTimes(frozenTools.length)
    expect(estimateToolSchemasTokens(frozenTools)).toBe(firstTools)
    expect(estimateToolSchemasTokens(frozenTools)).toBe(firstTools)
    expect(stringifySpy).toHaveBeenCalledTimes(frozenTools.length)

    stringifySpy.mockClear()
    const frozenBlocks = deepFreeze<ContentBlock[]>([
      { type: 'tool-removal', toolName: 'read_file' },
    ])
    const firstBlocks = estimateContent(frozenBlocks)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(estimateContent(frozenBlocks)).toBe(firstBlocks)
    expect(stringifySpy).toHaveBeenCalledTimes(1)

    stringifySpy.mockClear()
    const frozenMsg = createUserMessage({
      content: [{ type: 'tool-removal', toolName: 'write_file' }],
      source: { kind: 'user' },
    })
    const firstMsg = estimateMessage(frozenMsg)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(estimateMessage(frozenMsg)).toBe(firstMsg)
    expect(stringifySpy).toHaveBeenCalledTimes(1)

    stringifySpy.mockClear()
    const frozenSys = createMessage({
      role: 'system',
      content: [{ type: 'tool-removal', toolName: 'sys_tool' }],
      source: { kind: 'system-prompt' },
    })
    const firstSys = estimateSystemMessage(frozenSys)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(estimateSystemMessage(frozenSys)).toBe(firstSys)
    expect(estimateMessage(frozenSys)).toBe(firstSys)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
  })

  it('keeps systemMessageTokensCache and messageTokensCache isolated for the same deep-frozen object', () => {
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: '  hello world  ' }],
      source: { kind: 'user' },
    })
    const asSystem = estimateSystemMessage(userMsg)
    const asMessage = estimateMessage(userMsg)
    expect(asSystem).toBe(estimateTextTokens('hello world') + ROLE_OVERHEAD)
    expect(asMessage).toBe(estimateTextTokens('  hello world  ') + BLOCK_OVERHEAD + ROLE_OVERHEAD)
    expect(asSystem).not.toBe(asMessage)
    expect(estimateSystemMessage(userMsg)).toBe(asSystem)
    expect(estimateMessage(userMsg)).toBe(asMessage)
  })

  it('preserves exact estimateTextTokens output across ASCII, CJK, Kana, Hangul, fullwidth, and mixed inputs', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('abcd')).toBe(1)
    expect(estimateTextTokens('abcde')).toBe(2)
    expect(estimateTextTokens('你好世界')).toBe(4)
    expect(estimateTextTokens('こんにちは')).toBe(5)
    expect(estimateTextTokens('안녕하세요')).toBe(5)
    expect(estimateTextTokens('！？，。')).toBe(4)
    expect(estimateTextTokens('éé')).toBe(1)
    expect(estimateTextTokens('Hello 世界！')).toBe(Math.ceil((6 + 3 * 4) / 4))
  })
})

describe('memoization soundness against mutable and shallow-frozen graphs', () => {
  it('never caches mutable or shallow-frozen tool schemas and reflects nested mutations immediately', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const params: Record<string, unknown> = { type: 'object', note: 'short' }
    const tool: ToolSchema = { name: 'mut_tool', description: 'v1', parameters: params }
    const shallowFrozenTools = Object.freeze([tool])
    expect(Object.isFrozen(shallowFrozenTools)).toBe(true)
    expect(isDeepFrozen(shallowFrozenTools)).toBe(false)

    const before = estimateToolSchemasTokens(shallowFrozenTools)
    tool.description = 'v1 '.repeat(100)
    params.note = '中文扩展内容'.repeat(40)
    const after = estimateToolSchemasTokens(shallowFrozenTools)

    expect(after).toBeGreaterThan(before)
    expect(stringifySpy).toHaveBeenCalledTimes(2)
  })

  it('never caches mutable or shallow-frozen content blocks and reflects nested mutations immediately', () => {
    const block = { type: 'text' as const, text: 'short' }
    const shallowFrozenBlocks = Object.freeze([block])
    expect(Object.isFrozen(shallowFrozenBlocks)).toBe(true)
    expect(isDeepFrozen(shallowFrozenBlocks)).toBe(false)

    const before = estimateContent(shallowFrozenBlocks)
    block.text = 'updated content with much longer text '.repeat(20)
    const after = estimateContent(shallowFrozenBlocks)
    expect(after).toBeGreaterThan(before)
  })

  it('never caches shallow-frozen RequestMessage or system message objects when nested content mutates', () => {
    const userBlock = { type: 'text' as const, text: 'hi' }
    const userContent = [userBlock]
    const shallowUser = Object.freeze({
      role: 'user' as const,
      content: userContent,
    })
    expect(Object.isFrozen(shallowUser)).toBe(true)
    expect(isDeepFrozen(shallowUser)).toBe(false)

    const beforeUser = estimateMessage(shallowUser)
    userBlock.text = '你好世界'.repeat(30)
    const afterBlockMutation = estimateMessage(shallowUser)
    expect(afterBlockMutation).toBeGreaterThan(beforeUser)

    userContent.push({ type: 'text', text: 'extra block '.repeat(20) })
    const afterPush = estimateMessage(shallowUser)
    expect(afterPush).toBeGreaterThan(afterBlockMutation)

    const sysBlock = { type: 'text' as const, text: 'sys' }
    const shallowSys = Object.freeze({ content: [sysBlock] })
    expect(Object.isFrozen(shallowSys)).toBe(true)
    expect(isDeepFrozen(shallowSys)).toBe(false)

    const beforeSys = estimateSystemMessage(shallowSys)
    sysBlock.text = 'system prompt expanded '.repeat(30)
    expect(estimateSystemMessage(shallowSys)).toBeGreaterThan(beforeSys)
  })

  it('reflects reassigned content on a mutable message wrapper even when its initial content array is deep-frozen', () => {
    const frozenBlocks = deepFreeze<ContentBlock[]>([{ type: 'text', text: 'initial' }])
    const mutableMessage: { role: 'user'; content: readonly ContentBlock[] } = {
      role: 'user',
      content: frozenBlocks,
    }
    const before = estimateMessage(mutableMessage)
    mutableMessage.content = [{ type: 'text', text: 'reassigned much longer payload '.repeat(20) }]
    expect(estimateMessage(mutableMessage)).toBeGreaterThan(before)
  })
})

describe('memoization soundness for graphs with mutable leaves passed through deepFreeze', () => {
  it('stays uncached when deepFreeze encounters a Date leaf and reflects in-place Date mutation', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const mutableDate = new Date(0)
    const tools = deepFreeze<ToolSchema[]>([
      {
        name: 'date_tool',
        description: 'has a mutable Date leaf',
        parameters: { createdAt: mutableDate },
      },
    ])
    expect(isDeepFrozen(tools)).toBe(false)

    const before = estimateToolSchemasTokens(tools)
    mutableDate.setTime(Number.NaN)
    const after = estimateToolSchemasTokens(tools)

    expect(after).toBeLessThan(before)
    expect(stringifySpy).toHaveBeenCalledTimes(2)
  })

  it('stays uncached when deepFreeze encounters a Map or AbortSignal leaf', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const toolsWithMap = deepFreeze<ToolSchema[]>([
      {
        name: 'map_tool',
        description: 'has a Map leaf',
        parameters: { extra: new Map([['k', 'v']]) },
      },
    ])
    expect(isDeepFrozen(toolsWithMap)).toBe(false)
    estimateToolSchemasTokens(toolsWithMap)
    estimateToolSchemasTokens(toolsWithMap)
    expect(stringifySpy).toHaveBeenCalledTimes(2)

    stringifySpy.mockClear()
    const controller = new AbortController()
    const toolsWithSignal = deepFreeze<ToolSchema[]>([
      {
        name: 'signal_tool',
        description: 'has an AbortSignal leaf',
        parameters: { signal: controller.signal },
      },
    ])
    expect(isDeepFrozen(toolsWithSignal)).toBe(false)
    estimateToolSchemasTokens(toolsWithSignal)
    estimateToolSchemasTokens(toolsWithSignal)
    expect(stringifySpy).toHaveBeenCalledTimes(2)
  })

  it('stays uncached when deepFreeze encounters getter accessors on blocks, messages, system messages, or tools', () => {
    let dynamicText = 'short'
    const dynamicBlock: ContentBlock = {
      type: 'text',
      get text(): string {
        return dynamicText
      },
    }
    const blocks = deepFreeze([dynamicBlock])
    expect(isDeepFrozen(blocks)).toBe(false)

    const beforeBlocks = estimateContent(blocks)
    dynamicText = 'dynamic getter grew substantially '.repeat(25)
    expect(estimateContent(blocks)).toBeGreaterThan(beforeBlocks)

    let dynamicSysText = 'a'
    const dynamicSys = deepFreeze<Pick<RequestMessage, 'content'>>({
      content: [{
        type: 'text',
        get text(): string {
          return dynamicSysText
        },
      }],
    })
    expect(isDeepFrozen(dynamicSys)).toBe(false)
    const beforeSys = estimateSystemMessage(dynamicSys)
    dynamicSysText = '动态系统提示词扩展'.repeat(30)
    expect(estimateSystemMessage(dynamicSys)).toBeGreaterThan(beforeSys)

    let dynamicUserText = 'a'
    const dynamicUser = deepFreeze<RequestMessage>({
      role: 'user',
      content: [{
        type: 'text',
        get text(): string {
          return dynamicUserText
        },
      }],
    })
    expect(isDeepFrozen(dynamicUser)).toBe(false)
    const beforeUser = estimateMessage(dynamicUser)
    dynamicUserText = '动态用户消息内容增长'.repeat(30)
    expect(estimateMessage(dynamicUser)).toBeGreaterThan(beforeUser)

    let dynamicDesc = 'x'
    const dynamicTools = deepFreeze<ToolSchema[]>([
      {
        name: 'getter_tool',
        get description(): string {
          return dynamicDesc
        },
        parameters: { type: 'object' },
      },
    ])
    expect(isDeepFrozen(dynamicTools)).toBe(false)
    const beforeTools = estimateToolSchemasTokens(dynamicTools)
    dynamicDesc = 'dynamic tool description expanded '.repeat(30)
    expect(estimateToolSchemasTokens(dynamicTools)).toBeGreaterThan(beforeTools)
  })
})

function referenceToolSchemasTokens(tools: readonly ToolSchema[]): number {
  if (tools.length === 0) return 0
  return estimateTextTokens(JSON.stringify(tools)) + BLOCK_OVERHEAD
}

describe('per-tool and per-parameter caching across freshly allocated tool arrays and wrappers', () => {
  it('reuses per-tool cache with zero JSON.stringify calls across fresh unfrozen and newly deep-frozen arrays', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const frozenTools = deepFreeze(makeSampleTools())

    const expected = referenceToolSchemasTokens(frozenTools)
    stringifySpy.mockClear()

    // First call warms per-parameter, per-tool, and outer-array caches.
    expect(estimateToolSchemasTokens(frozenTools)).toBe(expected)
    expect(stringifySpy).toHaveBeenCalledTimes(frozenTools.length)

    stringifySpy.mockClear()

    // Fresh unfrozen array (`projectToolUpdates` path: `[...declarations.values()]`).
    const freshArray: ToolSchema[] = [...frozenTools]
    expect(isDeepFrozen(freshArray)).toBe(false)
    expect(estimateToolSchemasTokens(freshArray)).toBe(expected)

    // Brand-new deep-frozen outer array (`index.ts` `deepFreeze(projectedOptions)` path).
    const newlyFrozenArray = deepFreeze([...frozenTools])
    expect(newlyFrozenArray).not.toBe(frozenTools)
    expect(isDeepFrozen(newlyFrozenArray)).toBe(true)
    expect(estimateToolSchemasTokens(newlyFrozenArray)).toBe(expected)
    expect(estimateToolSchemasTokens(newlyFrozenArray)).toBe(expected)

    // Subset / reordered fresh array of the same deep-frozen ToolSchema elements.
    const reversedFresh: ToolSchema[] = [frozenTools[1], frozenTools[0]].filter(
      (entry): entry is ToolSchema => entry !== undefined,
    )
    const actualReversed = estimateToolSchemasTokens(reversedFresh)
    expect(stringifySpy).toHaveBeenCalledTimes(0)

    const expectedReversed = referenceToolSchemasTokens(reversedFresh)
    expect(actualReversed).toBe(expectedReversed)
  })

  it('reuses per-parameter cache across fresh ToolSchema wrappers and reflects in-place wrapper mutations immediately', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const frozenParamsA = deepFreeze<Record<string, unknown>>({
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词 / search query' },
        filters: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    })
    const frozenParamsB = deepFreeze<Record<string, unknown>>({
      type: 'object',
      properties: { path: { type: 'string' }, line: { type: 'integer' } },
    })

    const initialWrappers: ToolSchema[] = [
      { name: 'search_docs', description: 'Search docs 中文', parameters: frozenParamsA },
      { name: 'read_span', description: 'Read lines', parameters: frozenParamsB, deferLoading: true },
    ]
    const expectedInitial = referenceToolSchemasTokens(initialWrappers)
    stringifySpy.mockClear()

    // First pass serializes each unique frozen parameters object once.
    expect(estimateToolSchemasTokens(initialWrappers)).toBe(expectedInitial)
    expect(stringifySpy).toHaveBeenCalledTimes(2)

    stringifySpy.mockClear()

    // New wrappers with different key orders, descriptions, and deferLoading share the same frozen parameters.
    const rebuiltWrappers: ToolSchema[] = [
      { parameters: frozenParamsA, deferLoading: true, description: 'Updated "quoted"\n描述\\path', name: 'search_docs_v2' },
      { description: 'Fresh wrapper', name: 'read_span_v2', parameters: frozenParamsB },
    ]
    const actualRebuilt = estimateToolSchemasTokens(rebuiltWrappers)
    expect(stringifySpy).toHaveBeenCalledTimes(0)
    expect(actualRebuilt).toBe(referenceToolSchemasTokens(rebuiltWrappers))

    // Mutating wrapper metadata in place must update the estimate immediately with zero JSON.stringify calls.
    stringifySpy.mockClear()
    const mutableWrapper = rebuiltWrappers[0]
    expect(mutableWrapper).toBeDefined()
    if (mutableWrapper !== undefined) {
      mutableWrapper.description = '突变后的超长中文描述🚀\t\r\n'.repeat(20)
      Object.defineProperty(mutableWrapper, 'deferLoading', {
        value: undefined,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    const actualMutated = estimateToolSchemasTokens(rebuiltWrappers)
    expect(stringifySpy).toHaveBeenCalledTimes(0)
    expect(actualMutated).toBe(referenceToolSchemasTokens(rebuiltWrappers))

    // Reassigning parameters on the mutable wrapper must reflect the new schema immediately.
    if (mutableWrapper !== undefined) {
      mutableWrapper.parameters = { type: 'object', properties: { expanded: { type: 'string', description: 'x'.repeat(200) } } }
    }
    expect(estimateToolSchemasTokens(rebuiltWrappers)).toBe(referenceToolSchemasTokens(rebuiltWrappers))
  })

  it('matches JSON.stringify reference bit-for-bit across 120 randomized and edge-case ToolSchema combinations', () => {
    let seed = 0x5EED1234
    const nextInt = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % max
    }

    const stringSamples = [
      '',
      'plain_ascii_tool_name',
      'quote"backslash\\slash/',
      'controls:\u0000\u0001\u0007\b\t\n\u000b\f\r\u001f\u007f',
      '中文、日本語、한국어！？，。',
      'accented café naïve résumé — …',
      'emoji 🚀 and family 👨‍👩‍👧‍👦 and CJK-ExtB 𠮷',
      'lone-high:\uD800 lone-low:\uDC00 reversed:\uDC00\uD800 chain:\uD800\uD801\uDC00 end:\uD800',
      'line-sep:\u2028 para-sep:\u2029',
      'mixed "quotes" + 日本語 + \n\t\\ + \u0003 + 🚀',
    ]

    const paramPool = Array.from({ length: 8 }, (_, idx) => deepFreeze<Record<string, unknown>>({
      type: 'object',
      title: `Schema_${idx}_${idx % 2 === 0 ? '中文' : 'ASCII'}`,
      properties: {
        arg: { type: 'string', description: stringSamples[idx % stringSamples.length] },
        count: { type: 'integer', minimum: 0, maximum: idx + 10 },
      },
      required: idx % 3 === 0 ? ['arg'] : [],
    }))

    const makeOrderedTool = (
      orderIndex: number,
      name: string,
      description: string | undefined,
      parameters: Record<string, unknown>,
      deferMode: number,
      extraMeta: { nested: string; n: number } | undefined,
      useNullProto: boolean,
    ): ToolSchema => {
      let tool: ToolSchema
      if (orderIndex === 0) {
        tool = { name, description: description ?? '', parameters }
      } else if (orderIndex === 1) {
        tool = { parameters, name, description: description ?? '' }
      } else if (orderIndex === 2) {
        tool = { deferLoading: true, description: description ?? '', name, parameters }
      } else {
        tool = { description: description ?? '', parameters, name }
      }
      if (description === undefined) {
        Object.defineProperty(tool, 'description', {
          value: undefined,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      if (deferMode === 0) {
        tool.deferLoading = true
      } else if (deferMode === 1) {
        Object.defineProperty(tool, 'deferLoading', {
          value: false,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else if (deferMode === 2) {
        Object.defineProperty(tool, 'deferLoading', {
          value: undefined,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else if (orderIndex === 2) {
        delete tool.deferLoading
      }
      if (extraMeta !== undefined) {
        Object.defineProperty(tool, 'extraMeta', {
          value: extraMeta,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      if (useNullProto) {
        Object.setPrototypeOf(tool, null)
      }
      return tool
    }

    for (let trial = 0; trial < 120; trial++) {
      const toolCount = trial === 0 ? 1 : trial === 1 ? 50 : 1 + nextInt(6)
      const tools: ToolSchema[] = []
      for (let t = 0; t < toolCount; t++) {
        const params = nextInt(5) === 0
          ? { type: 'object', mutable: `m_${trial}_${t}` }
          : (paramPool[nextInt(paramPool.length)] ?? paramPool[0] ?? { type: 'object' })
        const name = stringSamples[nextInt(stringSamples.length)] ?? ''
        const description = nextInt(12) === 0 ? undefined : (stringSamples[nextInt(stringSamples.length)] ?? '')
        const extraMeta = nextInt(15) === 0 ? { nested: 'extra_fallback', n: trial } : undefined
        const tool = makeOrderedTool(
          nextInt(4),
          name,
          description,
          params,
          nextInt(4),
          extraMeta,
          nextInt(10) === 0,
        )
        tools.push(nextInt(3) === 0 ? deepFreeze(tool) : tool)
      }

      const expected = referenceToolSchemasTokens(tools)
      expect(estimateToolSchemasTokens(tools)).toBe(expected)
      expect(estimateToolSchemasTokens(deepFreeze([...tools]))).toBe(expected)
    }
  })

  it('matches JSON.stringify quarter-tokens bit-for-bit across all 65,536 BMP UTF-16 code units', () => {
    const frozenParams = deepFreeze<Record<string, unknown>>({ type: 'object' })
    const chunkSize = 256
    for (let start = 0; start < 0x10000; start += chunkSize) {
      let chunk = ''
      for (let code = start; code < start + chunkSize; code++) {
        chunk += String.fromCharCode(code)
      }
      const wrapper: ToolSchema = {
        name: `bmp_${start}`,
        description: chunk,
        parameters: frozenParams,
      }
      const expected = referenceToolSchemasTokens([wrapper])
      expect(estimateToolSchemasTokens([wrapper])).toBe(expected)
    }
  })

  it('falls back safely for custom toJSON on tool elements or tools arrays', () => {
    const frozenParams = deepFreeze<Record<string, unknown>>({ type: 'object' })
    const toolWithToJson: ToolSchema = Object.assign(
      { name: 'custom_json', description: 'ignored', parameters: frozenParams },
      {
        toJSON(key: string): Record<string, unknown> {
          return { serializedIndexKey: key, expanded: '自定义序列化内容'.repeat(10) }
        },
      },
    )
    const toolsWithElementToJson: ToolSchema[] = [toolWithToJson]
    expect(estimateToolSchemasTokens(toolsWithElementToJson)).toBe(
      referenceToolSchemasTokens(toolsWithElementToJson),
    )

    const arrayWithToJson: ToolSchema[] = Object.assign(
      [{ name: 'a', description: 'b', parameters: frozenParams }],
      {
        toJSON(): string {
          return 'override_array_to_json_payload_中文'
        },
      },
    )
    expect(estimateToolSchemasTokens(arrayWithToJson)).toBe(
      referenceToolSchemasTokens(arrayWithToJson),
    )
  })

  it('falls back to JSON.stringify for Proxy tools and Proxy tools arrays whose has-trap hides toJSON', () => {
    const frozenParams = deepFreeze<Record<string, unknown>>({ type: 'object' })
    const proxyToJson = (): { payload: string } => ({ payload: 'X'.repeat(400) })

    const baseTool: ToolSchema = {
      name: 'proxy_tool',
      description: 'short',
      parameters: frozenParams,
    }
    const proxyTool = new Proxy<ToolSchema>(baseTool, {
      has(target, prop): boolean {
        if (prop === 'toJSON') return false
        return Reflect.has(target, prop)
      },
      get(target, prop, receiver): unknown {
        if (prop === 'toJSON') return proxyToJson
        return Reflect.get(target, prop, receiver)
      },
    })
    expect('toJSON' in proxyTool).toBe(false)

    const toolsWithProxyElement: ToolSchema[] = [proxyTool]
    const expectedElementTokens = referenceToolSchemasTokens(toolsWithProxyElement)
    expect(estimateToolSchemasTokens(toolsWithProxyElement)).toBe(expectedElementTokens)
    expect(expectedElementTokens).toBeGreaterThan(referenceToolSchemasTokens([baseTool]))

    const baseTools: ToolSchema[] = [baseTool]
    const proxyToolsArray = new Proxy<ToolSchema[]>(baseTools, {
      has(target, prop): boolean {
        if (prop === 'toJSON') return false
        return Reflect.has(target, prop)
      },
      get(target, prop, receiver): unknown {
        if (prop === 'toJSON') return proxyToJson
        return Reflect.get(target, prop, receiver)
      },
    })
    expect('toJSON' in proxyToolsArray).toBe(false)

    const expectedArrayTokens = referenceToolSchemasTokens(proxyToolsArray)
    expect(estimateToolSchemasTokens(proxyToolsArray)).toBe(expectedArrayTokens)
    expect(expectedArrayTokens).toBeGreaterThan(referenceToolSchemasTokens(baseTools))
  })
})
