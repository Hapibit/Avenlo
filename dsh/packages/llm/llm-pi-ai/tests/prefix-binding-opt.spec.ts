/** Bit-for-bit digest parity and mutation safety for deep-frozen serialization memoization in prefix-binding. */
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, Context as PiContext, Message as PiMessage, Tool as PiTool } from '@earendil-works/pi-ai'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, RequestMessage, ToolCallId, ToolSchema } from '@deepseek-ai/dsh-llm'
import { deepFreeze, isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { toPiContext } from '../src/context.ts'
import { bindThinkingToPrefix } from '../src/prefix-binding.ts'
import type { PrefixDigests } from '../src/prefix-binding.ts'
import { toPiReplayState } from '../src/replay.ts'

const DIGEST_SEED = 'dsh-llm-pi-ai/prefix-binding/v2'

function referenceChain(previous: string, value: unknown): string {
  return createHash('sha256').update(previous).update('\0').update(JSON.stringify(value)).digest('hex')
}

function referenceDigest(context: PiContext): string {
  let digest = referenceChain(DIGEST_SEED, {
    systemPrompt: context.systemPrompt ?? null,
    tools: context.tools ?? null,
  })
  for (const message of context.messages) {
    digest = referenceChain(digest, message)
  }
  return digest
}

function makeToolSchemaFields(index: number): ToolSchema {
  return {
    name: `tool_${String(index)}`,
    description: `Synthetic tool ${String(index)} with "quotes", \\slashes\\, and 中文描述.`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: `Query param for tool ${String(index)}` },
        limit: { type: 'number', minimum: 1, maximum: 100 },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
  }
}

function makeTool(index: number): PiTool {
  return makeToolSchemaFields(index)
}

function makeAssistant(
  index: number,
  content: AssistantMessage['content'],
): AssistantMessage {
  return {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-test',
    usage: {
      input: 100 + index,
      output: 50 + index,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150 + 2 * index,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 1000 + index,
    content,
  }
}

function makeMixedMessages(): PiMessage[] {
  return [
    { role: 'user', content: 'Turn 0: plain user prompt with 中文 & "quotes"\nline2', timestamp: 1 },
    makeAssistant(1, [
      { type: 'thinking', thinking: 'internal reasoning', thinkingSignature: 'sig_1' },
      { type: 'thinking', thinking: 'redacted payload', redacted: true },
      { type: 'toolCall', id: 'call_1', name: 'tool_0', arguments: { query: 'alpha' } },
    ]),
    {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'tool_0',
      content: [{ type: 'text', text: '{"result":"ok","count":42}' }],
      isError: false,
      timestamp: 2,
    },
    makeAssistant(3, [
      { type: 'thinking', thinking: 'unsigned thinking', thinkingSignature: '' },
      { type: 'text', text: 'Final answer with unicode: 🚀 and escapes \\n\\t' },
    ]),
    {
      role: 'user',
      content: [{ type: 'text', text: 'Follow-up block array message' }],
      timestamp: 4,
    },
  ]
}

describe('prefix-binding deep-frozen serialization memoization', () => {
  it('matches reference SHA-256 bit-for-bit across systemPrompt, tools, and message shapes', () => {
    const fiftyFrozenTools = deepFreeze(Array.from({ length: 50 }, (_, index) => makeTool(index)))
    const emptyFrozenTools = deepFreeze<PiTool[]>([])
    const frozenMessages = deepFreeze(makeMixedMessages())
    expect(isDeepFrozen(fiftyFrozenTools)).toBe(true)
    expect(isDeepFrozen(frozenMessages)).toBe(true)

    const systemPrompts: (string | undefined)[] = [
      undefined,
      '',
      'Simple system prompt.',
      'Escapes "quotes" \\backslash\\ \n\r\t and 中文 🚀 \u2028\u2029 lone:\ud800',
    ]
    const toolSets: (PiTool[] | undefined)[] = [
      undefined,
      [],
      emptyFrozenTools,
      fiftyFrozenTools,
    ]

    for (const systemPrompt of systemPrompts) {
      for (const tools of toolSets) {
        const context: PiContext = {
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          ...(tools !== undefined ? { tools } : {}),
          messages: frozenMessages,
        }
        const expected = referenceDigest(context)
        const digests: PrefixDigests = new Map()
        // Pre-populate prefix digest for the signed assistant message so nothing is stripped.
        const headerDigest = referenceChain(DIGEST_SEED, {
          systemPrompt: context.systemPrompt ?? null,
          tools: context.tools ?? null,
        })
        const firstMsg = frozenMessages[0]
        const secondMsg = frozenMessages[1]
        if (firstMsg === undefined || secondMsg === undefined || secondMsg.role !== 'assistant') {
          throw new Error('expected mixed messages fixture')
        }
        digests.set(secondMsg, referenceChain(headerDigest, firstMsg))

        const first = bindThinkingToPrefix(context, 'anthropic-messages', digests, false, () => {})
        const second = bindThinkingToPrefix(context, 'anthropic-messages', digests, false, () => {})
        expect(first.context).toBe(context)
        expect(first.digest).toBe(expected)
        expect(second.digest).toBe(expected)
      }
    }
  })

  it('recomputes accurately when prefix diverges or duplicate deep-frozen messages appear', () => {
    const tools = deepFreeze(Array.from({ length: 10 }, (_, index) => makeTool(index)))
    const sharedUser = deepFreeze<PiMessage>({ role: 'user', content: 'repeated turn', timestamp: 7 })
    const tailAssistant = deepFreeze<PiMessage>(makeAssistant(2, [{ type: 'text', text: 'steady reply' }]))

    const base: PiContext = { systemPrompt: 'sys-A', tools, messages: [sharedUser, tailAssistant, sharedUser] }
    const changedSystem: PiContext = { systemPrompt: 'sys-B', tools, messages: [sharedUser, tailAssistant, sharedUser] }
    const replacedHead: PiContext = {
      systemPrompt: 'sys-A',
      tools,
      messages: [deepFreeze<PiMessage>({ role: 'user', content: 'compacted', timestamp: 99 }), tailAssistant, sharedUser],
    }

    const digests: PrefixDigests = new Map()
    const baseResult = bindThinkingToPrefix(base, 'anthropic-messages', digests, false, () => {})
    const changedSystemResult = bindThinkingToPrefix(changedSystem, 'anthropic-messages', digests, false, () => {})
    const replacedHeadResult = bindThinkingToPrefix(replacedHead, 'anthropic-messages', digests, false, () => {})

    expect(baseResult.digest).toBe(referenceDigest(base))
    expect(changedSystemResult.digest).toBe(referenceDigest(changedSystem))
    expect(replacedHeadResult.digest).toBe(referenceDigest(replacedHead))
    expect(baseResult.digest).not.toBe(changedSystemResult.digest)
    expect(baseResult.digest).not.toBe(replacedHeadResult.digest)
  })

  it('never conflates stripped thinking copies with deep-frozen originals', () => {
    const tools = deepFreeze([makeTool(0)])
    const userMsg = deepFreeze<PiMessage>({ role: 'user', content: 'hello', timestamp: 1 })
    const signedAssistant = deepFreeze(makeAssistant(1, [
      { type: 'thinking', thinking: 'secret', thinkingSignature: 'sig_abc' },
      { type: 'text', text: 'visible reply' },
    ]))
    const context: PiContext = { systemPrompt: 'sys', tools, messages: [userMsg, signedAssistant] }

    // First call without recorded prefixDigest strips signed thinking.
    let omittedCount = 0
    const stripped = bindThinkingToPrefix(context, 'anthropic-messages', new Map(), false, (count) => {
      omittedCount = count
    })
    expect(omittedCount).toBe(1)
    expect(stripped.context).not.toBe(context)
    expect(stripped.digest).toBe(referenceDigest(stripped.context))
    expect(stripped.digest).not.toBe(referenceDigest(context))

    // Second call with matching recorded prefixDigest keeps the original deep-frozen message intact.
    const headerDigest = referenceChain(DIGEST_SEED, { systemPrompt: 'sys', tools })
    const matchingDigests: PrefixDigests = new Map([[signedAssistant, referenceChain(headerDigest, userMsg)]])
    const kept = bindThinkingToPrefix(context, 'anthropic-messages', matchingDigests, false, () => {
      throw new Error('expected no omission')
    })
    expect(kept.context).toBe(context)
    expect(kept.digest).toBe(referenceDigest(context))
  })

  it('immediately reflects mutations on non-frozen and shallow-frozen tools arrays', () => {
    const mutableTool = makeTool(0)
    const mutableTools: PiTool[] = [mutableTool]
    const contextMutable: PiContext = {
      systemPrompt: 'sys',
      tools: mutableTools,
      messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
    }
    const beforePush = bindThinkingToPrefix(contextMutable, 'anthropic-messages', new Map(), false, () => {})
    expect(beforePush.digest).toBe(referenceDigest(contextMutable))

    mutableTools.push(makeTool(1))
    const afterPush = bindThinkingToPrefix(contextMutable, 'anthropic-messages', new Map(), false, () => {})
    expect(afterPush.digest).toBe(referenceDigest(contextMutable))
    expect(afterPush.digest).not.toBe(beforePush.digest)

    const nestedMutableTool = makeTool(2)
    const shallowFrozenTools = Object.freeze([nestedMutableTool]) as PiTool[]
    expect(isDeepFrozen(shallowFrozenTools)).toBe(false)
    const contextShallow: PiContext = {
      systemPrompt: 'sys',
      tools: shallowFrozenTools,
      messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
    }
    const beforeMutate = bindThinkingToPrefix(contextShallow, 'anthropic-messages', new Map(), false, () => {})
    expect(beforeMutate.digest).toBe(referenceDigest(contextShallow))

    nestedMutableTool.description = 'mutated description'
    const afterMutate = bindThinkingToPrefix(contextShallow, 'anthropic-messages', new Map(), false, () => {})
    expect(afterMutate.digest).toBe(referenceDigest(contextShallow))
    expect(afterMutate.digest).not.toBe(beforeMutate.digest)
  })

  it('immediately reflects mutations on non-frozen and shallow-frozen messages', () => {
    const mutableBlock = { type: 'text' as const, text: 'original text' }
    const mutableMessage: PiMessage = { role: 'user', content: [mutableBlock], timestamp: 1 }
    const contextMutable: PiContext = { systemPrompt: 'sys', messages: [mutableMessage] }

    const beforeMutable = bindThinkingToPrefix(contextMutable, 'anthropic-messages', new Map(), false, () => {})
    expect(beforeMutable.digest).toBe(referenceDigest(contextMutable))

    mutableBlock.text = 'updated text'
    const afterMutable = bindThinkingToPrefix(contextMutable, 'anthropic-messages', new Map(), false, () => {})
    expect(afterMutable.digest).toBe(referenceDigest(contextMutable))
    expect(afterMutable.digest).not.toBe(beforeMutable.digest)

    const shallowInnerBlock = { type: 'text' as const, text: 'shallow v1' }
    const shallowFrozenMessage = Object.freeze({
      role: 'user' as const,
      content: [shallowInnerBlock],
      timestamp: 2,
    })
    expect(isDeepFrozen(shallowFrozenMessage)).toBe(false)
    const contextShallow: PiContext = { systemPrompt: 'sys', messages: [shallowFrozenMessage] }

    const beforeShallow = bindThinkingToPrefix(contextShallow, 'anthropic-messages', new Map(), false, () => {})
    expect(beforeShallow.digest).toBe(referenceDigest(contextShallow))

    shallowInnerBlock.text = 'shallow v2'
    const afterShallow = bindThinkingToPrefix(contextShallow, 'anthropic-messages', new Map(), false, () => {})
    expect(afterShallow.digest).toBe(referenceDigest(contextShallow))
    expect(afterShallow.digest).not.toBe(beforeShallow.digest)
  })

  it('does not cache non-plain graphs even after deepFreeze and skips non-Anthropic APIs', () => {
    const nonPlainContext: PiContext = { systemPrompt: 'sys', messages: [] }
    const nonAnthropic = bindThinkingToPrefix(nonPlainContext, 'openai-completions', new Map(), false, () => {})
    expect(nonAnthropic).toEqual({ context: nonPlainContext })

    const liveDate = new Date(1_700_000_000_000)
    const toolWithDate = deepFreeze({
      name: 'dated_tool',
      description: 'has non-plain Date leaf',
      parameters: { type: 'object', defaultDate: liveDate },
    })
    expect(isDeepFrozen(toolWithDate)).toBe(false)
    const toolsWithDate = deepFreeze([toolWithDate]) as PiTool[]
    expect(isDeepFrozen(toolsWithDate)).toBe(false)
    const ctx: PiContext = { systemPrompt: 'sys', tools: toolsWithDate, messages: [] }

    const beforeDateMut = bindThinkingToPrefix(ctx, 'anthropic-messages', new Map(), false, () => {})
    expect(beforeDateMut.digest).toBe(referenceDigest(ctx))

    liveDate.setTime(1_700_000_001_000)
    const afterDateMut = bindThinkingToPrefix(ctx, 'anthropic-messages', new Map(), false, () => {})
    expect(afterDateMut.digest).toBe(referenceDigest(ctx))
    expect(afterDateMut.digest).not.toBe(beforeDateMut.digest)
  })

  it('hits per-element cache for unfrozen plain tool arrays with deep-frozen PiTools while handling sparse arrays', () => {
    const frozenTools = Array.from({ length: 10 }, (_, index) => deepFreeze(makeTool(index)))
    const userMsg = deepFreeze<PiMessage>({ role: 'user', content: 'hello', timestamp: 1 })
    const firstCtx: PiContext = { systemPrompt: 'sys', tools: [...frozenTools], messages: [userMsg] }
    const first = bindThinkingToPrefix(firstCtx, 'anthropic-messages', new Map(), false, () => {})
    expect(first.digest).toBe(referenceDigest(firstCtx))

    const secondCtx: PiContext = { systemPrompt: 'sys', tools: [...frozenTools], messages: [userMsg] }
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    try {
      const second = bindThinkingToPrefix(secondCtx, 'anthropic-messages', new Map(), false, () => {})
      expect(second.digest).toBe(first.digest)
      // Only systemPrompt is stringified; all 10 deep-frozen PiTools and the historical user message hit cache.
      expect(stringifySpy).toHaveBeenCalledTimes(1)
      expect(stringifySpy).toHaveBeenCalledWith('sys')
    } finally {
      stringifySpy.mockRestore()
    }
    expect(first.digest).toBe(referenceDigest(secondCtx))

    const sparseTools: PiTool[] = new Array<PiTool>(2)
    const firstFrozenTool = frozenTools[0]
    if (firstFrozenTool === undefined) throw new Error('expected frozen tool')
    sparseTools[0] = firstFrozenTool
    const sparseCtx: PiContext = { systemPrompt: 'sys', tools: sparseTools, messages: [userMsg] }
    const sparseResult = bindThinkingToPrefix(sparseCtx, 'anthropic-messages', new Map(), false, () => {})
    expect(sparseResult.digest).toBe(referenceDigest(sparseCtx))
  })

  it('invokes unfrozen array element getters at most once without double-reading', () => {
    const frozenTool0 = deepFreeze(makeTool(0))
    const frozenTool1 = deepFreeze(makeTool(1))
    const userMsg = deepFreeze<PiMessage>({ role: 'user', content: 'hello', timestamp: 1 })

    let index0GetterCalls = 0
    const getterAt0Tools: PiTool[] = [frozenTool0, frozenTool1]
    Object.defineProperty(getterAt0Tools, 0, {
      enumerable: true,
      configurable: true,
      get() {
        index0GetterCalls++
        return frozenTool0
      },
    })
    const getterAt0Ctx: PiContext = { systemPrompt: 'sys', tools: getterAt0Tools, messages: [userMsg] }
    const boundAt0 = bindThinkingToPrefix(getterAt0Ctx, 'anthropic-messages', new Map(), false, () => {})
    expect(index0GetterCalls).toBe(1)
    index0GetterCalls = 0
    expect(boundAt0.digest).toBe(referenceDigest(getterAt0Ctx))
    expect(index0GetterCalls).toBe(1)

    let index1GetterCalls = 0
    const getterAt1Tools: PiTool[] = [frozenTool0, frozenTool1]
    Object.defineProperty(getterAt1Tools, 1, {
      enumerable: true,
      configurable: true,
      get() {
        index1GetterCalls++
        return frozenTool1
      },
    })
    const getterAt1Ctx: PiContext = { systemPrompt: 'sys', tools: getterAt1Tools, messages: [userMsg] }
    const boundAt1 = bindThinkingToPrefix(getterAt1Ctx, 'anthropic-messages', new Map(), false, () => {})
    expect(index1GetterCalls).toBe(1)
    index1GetterCalls = 0
    expect(boundAt1.digest).toBe(referenceDigest(getterAt1Ctx))
    expect(index1GetterCalls).toBe(1)
  })
})

function makeToolSchema(index: number, deferLoading?: true): ToolSchema {
  return deepFreeze({
    ...makeToolSchemaFields(index),
    ...(deferLoading === undefined ? {} : { deferLoading }),
  })
}

function makeSignedAssistantMessage(
  callId: ToolCallId,
  toolName: string,
  signature: string,
  prefixDigest: string,
  provider = 'anthropic',
  model = 'claude-test',
): Message {
  const native = makeAssistant(1, [
    { type: 'thinking', thinking: `reasoning ${signature}`, thinkingSignature: signature },
    { type: 'thinking', thinking: `redacted ${signature}`, redacted: true },
    { type: 'toolCall', id: callId, name: toolName, arguments: { query: signature } },
  ])
  const replayState = toPiReplayState(
    { ...native, provider, model, stopReason: 'toolUse' },
    model,
    prefixDigest,
  )
  return createAssistantMessage({
    content: [
      { type: 'reasoning', text: `reasoning ${signature}` },
      { type: 'reasoning', text: `redacted ${signature}` },
      { type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ query: signature }) },
    ],
    source: { provider, model, replayState },
  })
}

describe('end-to-end toPiContext -> bindThinkingToPrefix production caching', () => {
  it('reuses deep-frozen tools and messages across turns with zero redundant JSON.stringify on history', () => {
    const baseTools = deepFreeze<ToolSchema[]>([
      ...Array.from({ length: 50 }, (_, index) => makeToolSchema(index)),
      makeToolSchema(50, true),
    ])
    const leadingSystem = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'System rules for production multi-turn caching.' }],
      source: { kind: 'system-prompt' },
    })
    const userTurn1 = createUserMessage({
      content: [{ type: 'text', text: 'Turn 1: run tool_0.' }],
      source: { kind: 'user' },
    })
    const midSystem = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'Mid-conversation policy update.' }],
      source: { kind: 'system-prompt' },
    })
    const devUpdate = createDeveloperMessage({
      source: { kind: 'tool-registry' },
      content: [
        { type: 'text', text: 'Activated deferred tool.' },
        { type: 'tool-addition', toolName: 'tool_50' },
        { type: 'tool-removal', toolName: 'tool_49' },
      ],
    })

    const turn1Messages: RequestMessage[] = [leadingSystem, userTurn1, midSystem, devUpdate]
    const options1: GenerateOptions = {
      provider: 'anthropic',
      model: 'claude-test',
      system: 'Base prompt',
      tools: baseTools,
      messages: turn1Messages,
    }
    const digests1: PrefixDigests = new Map()
    const converted1 = toPiContext(options1, undefined, undefined, true, digests1)
    expect(isDeepFrozen(converted1.tools)).toBe(true)
    expect(converted1.tools).toHaveLength(50)
    expect(converted1.messages).toHaveLength(3)
    for (const msg of converted1.messages) {
      expect(isDeepFrozen(msg)).toBe(true)
    }

    const bound1 = bindThinkingToPrefix(converted1, 'anthropic-messages', digests1, false, () => {
      throw new Error('unexpected omission on turn 1')
    })
    expect(bound1.context).toBe(converted1)
    expect(bound1.digest).toBe(referenceDigest(converted1))
    if (bound1.digest === undefined) throw new Error('expected Anthropic digest on turn 1')

    // Turn 2: append assistant (with recorded prefixDigest), tool result, and user message on a fresh array.
    const call1 = brandString<ToolCallId>('call_turn_1')
    const assistantTurn1 = makeSignedAssistantMessage(call1, 'tool_0', 'sig_turn_1', bound1.digest)
    const toolResultTurn1 = createToolResultMessage({
      callId: call1,
      content: [{ type: 'text', text: '{"ok":true}' }],
      isError: false,
    })
    const userTurn2 = createUserMessage({
      content: [{ type: 'text', text: 'Turn 2: continue.' }],
      source: { kind: 'user' },
    })
    const turn2Messages: RequestMessage[] = [...turn1Messages, assistantTurn1, toolResultTurn1, userTurn2]
    const options2: GenerateOptions = {
      provider: 'anthropic',
      model: 'claude-test',
      system: 'Base prompt',
      tools: baseTools,
      messages: turn2Messages,
    }

    const digests2: PrefixDigests = new Map()
    const spyTurn2 = vi.spyOn(JSON, 'stringify')
    let converted2: PiContext
    let bound2: ReturnType<typeof bindThinkingToPrefix>
    let turn2Stringified: unknown[]
    try {
      converted2 = toPiContext(options2, undefined, undefined, true, digests2)
      bound2 = bindThinkingToPrefix(converted2, 'anthropic-messages', digests2, false, () => {
        throw new Error('unexpected omission on turn 2')
      })
      turn2Stringified = spyTurn2.mock.calls.map((call): unknown => call[0])
    } finally {
      spyTurn2.mockRestore()
    }

    expect(converted2.tools).toBe(converted1.tools)
    expect(isDeepFrozen(converted2.tools)).toBe(true)
    for (let index = 0; index < converted1.messages.length; index++) {
      expect(converted2.messages[index]).toBe(converted1.messages[index])
    }
    for (const msg of converted2.messages) {
      expect(isDeepFrozen(msg)).toBe(true)
    }
    // Zero JSON.stringify calls for header, tools, or any of the 3 historical messages; only the 3 new messages.
    expect(turn2Stringified).toEqual(converted2.messages.slice(3))
    expect(bound2.context).toBe(converted2)
    expect(bound2.digest).toBe(referenceDigest(converted2))
    if (bound2.digest === undefined) throw new Error('expected Anthropic digest on turn 2')

    // Turn 3: fresh unfrozen tools array + shallow-cloned deferred tool (simulating projectToolUpdates) + 1 new message.
    const deferredTool = baseTools[50]
    if (deferredTool === undefined) throw new Error('expected deferred tool')
    const freshToolsArray: ToolSchema[] = [
      ...baseTools.slice(0, 50),
      { ...deferredTool, deferLoading: true },
    ]
    const userTurn3 = createUserMessage({
      content: [{ type: 'text', text: 'Turn 3: final question.' }],
      source: { kind: 'user' },
    })
    const options3: GenerateOptions = {
      provider: 'anthropic',
      model: 'claude-test',
      system: 'Base prompt',
      tools: freshToolsArray,
      messages: [...turn2Messages, userTurn3],
    }

    const digests3: PrefixDigests = new Map()
    const spyTurn3 = vi.spyOn(JSON, 'stringify')
    let converted3: PiContext
    let bound3: ReturnType<typeof bindThinkingToPrefix>
    let turn3Stringified: unknown[]
    try {
      converted3 = toPiContext(options3, undefined, undefined, true, digests3)
      bound3 = bindThinkingToPrefix(converted3, 'anthropic-messages', digests3, false, () => {
        throw new Error('unexpected omission on turn 3')
      })
      turn3Stringified = spyTurn3.mock.calls.map((call): unknown => call[0])
    } finally {
      spyTurn3.mockRestore()
    }

    expect(isDeepFrozen(converted3.tools)).toBe(true)
    for (let index = 0; index < 50; index++) {
      expect(converted3.tools?.[index]).toBe(converted1.tools?.[index])
    }
    for (let index = 0; index < converted2.messages.length; index++) {
      expect(converted3.messages[index]).toBe(converted2.messages[index])
    }
    // Only systemPrompt string + the 1 newly appended user message are stringified; 0 calls on 50 tools or 6 history msgs.
    expect(turn3Stringified).toEqual([converted3.systemPrompt, converted3.messages[6]])
    expect(bound3.context).toBe(converted3)
    expect(bound3.digest).toBe(referenceDigest(converted3))
  })

  it('never serves stale cache across mid-convo system support, toolName, api, manualThinking, or tool edits', () => {
    const tool0 = makeToolSchema(0)
    const deferredV1 = makeToolSchema(1, true)
    const callId = brandString<ToolCallId>('call_switch')
    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } })
    const midSys = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'dynamic rule' }],
      source: { kind: 'system-prompt' },
    })
    const devAdd = createDeveloperMessage({
      source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'tool_1' }],
    })

    // 1. Toggle supportsMidConvoSystemMessages on the exact same deep-frozen system message.
    const nativeCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0, deferredV1], messages: [userMsg, midSys, devAdd] },
      undefined, undefined, true,
    )
    const fallbackCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0, deferredV1], messages: [userMsg, midSys, devAdd] },
      undefined, undefined, false,
    )
    expect(nativeCtx.messages[1]).toEqual({ role: 'system', content: 'dynamic rule', timestamp: 0 })
    expect(fallbackCtx.messages[1]).toEqual({
      role: 'user',
      content: '<system-reminder>\ndynamic rule\n</system-reminder>',
      timestamp: 0,
    })
    expect(bindThinkingToPrefix(nativeCtx, 'anthropic-messages', new Map(), false, () => {}).digest)
      .toBe(referenceDigest(nativeCtx))
    expect(bindThinkingToPrefix(fallbackCtx, 'anthropic-messages', new Map(), false, () => {}).digest)
      .toBe(referenceDigest(fallbackCtx))

    // 2. Same deep-frozen tool result message changes toolName when preceding assistant disappears (compaction).
    const baseDigests: PrefixDigests = new Map()
    const baseCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0], messages: [userMsg] },
      undefined, undefined, true, baseDigests,
    )
    const baseDigest = bindThinkingToPrefix(baseCtx, 'anthropic-messages', baseDigests, false, () => {}).digest
    if (baseDigest === undefined) throw new Error('expected base digest')

    const assistantMsg = makeSignedAssistantMessage(callId, 'tool_0', 'sig_switch', baseDigest)
    const toolResultMsg = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'result payload' }],
      isError: false,
    })

    const pairedDigests: PrefixDigests = new Map()
    const pairedCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0], messages: [userMsg, assistantMsg, toolResultMsg] },
      undefined, undefined, true, pairedDigests,
    )
    expect(pairedCtx.messages[2]).toMatchObject({ role: 'toolResult', toolName: 'tool_0' })
    const pairedBound = bindThinkingToPrefix(pairedCtx, 'anthropic-messages', pairedDigests, false, () => {
      throw new Error('expected signed thinking to stay intact on matching prefix')
    })
    expect(pairedBound.context).toBe(pairedCtx)
    expect(pairedBound.digest).toBe(referenceDigest(pairedCtx))

    const orphanedCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0], messages: [userMsg, toolResultMsg] },
      undefined, undefined, true,
    )
    expect(orphanedCtx.messages[1]).toMatchObject({ role: 'toolResult', toolName: 'unknown' })
    expect(bindThinkingToPrefix(orphanedCtx, 'anthropic-messages', new Map(), false, () => {}).digest)
      .toBe(referenceDigest(orphanedCtx))

    // 3. Switching api, system prompt, and manualThinking never corrupts cached deep-frozen AssistantMessage.
    const nonAnthropic = bindThinkingToPrefix(pairedCtx, 'openai-completions', pairedDigests, false, () => {})
    expect(nonAnthropic).toEqual({ context: pairedCtx })

    const compactedUser = createUserMessage({ content: [{ type: 'text', text: 'compacted' }], source: { kind: 'user' } })
    const compactedDigests: PrefixDigests = new Map()
    const compactedCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0], messages: [compactedUser, assistantMsg, toolResultMsg] },
      undefined, undefined, true, compactedDigests,
    )
    let omittedAdaptive = 0
    const strippedAdaptive = bindThinkingToPrefix(compactedCtx, 'anthropic-messages', compactedDigests, false, (count) => {
      omittedAdaptive = count
    })
    expect(omittedAdaptive).toBe(1)
    expect(strippedAdaptive.context).not.toBe(compactedCtx)
    expect(strippedAdaptive.digest).toBe(referenceDigest(strippedAdaptive.context))

    // Manual thinking keeps the open tool round assistant even on the compacted prefix.
    const keptManual = bindThinkingToPrefix(compactedCtx, 'anthropic-messages', compactedDigests, true, () => {
      throw new Error('manualThinking should keep open tool round thinking')
    })
    expect(keptManual.context).toBe(compactedCtx)
    expect(keptManual.digest).toBe(referenceDigest(compactedCtx))

    // 4. Updating a deferred tool's description invalidates cached developer tool-addition message.
    const deferredV2 = deepFreeze<ToolSchema>({
      ...deferredV1,
      description: 'Updated description for tool_1',
    })
    const updatedDevCtx = toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0, deferredV2], messages: [userMsg, devAdd] },
      undefined, undefined, true,
    )
    expect(updatedDevCtx.messages[1]).toMatchObject({
      role: 'system',
      toolsAdded: [{ name: 'tool_1', description: 'Updated description for tool_1' }],
    })
    expect(bindThinkingToPrefix(updatedDevCtx, 'anthropic-messages', new Map(), false, () => {}).digest)
      .toBe(referenceDigest(updatedDevCtx))

    // Removing the referenced tool still throws INVALID_REQUEST on the cached developer message.
    expect(() => toPiContext(
      { provider: 'anthropic', model: 'claude-test', tools: [tool0], messages: [userMsg, devAdd] },
      undefined, undefined, true,
    )).toThrow(/undeclared tool "tool_1"/)

    // 5. Replay degradation observer still fires on cache hit for a deep-frozen degraded assistant message.
    const degradedAssistant = createAssistantMessage({
      content: [{ type: 'text', text: 'fallback reply' }],
      source: { provider: 'anthropic', model: 'claude-test', replayState: { response: { kind: 'other', version: 2 }, blocks: [] } },
    })
    const degradeReasons: string[] = []
    const degraded1 = toPiContext(
      { provider: 'anthropic', model: 'claude-test', messages: [degradedAssistant] },
      undefined, (reason) => { degradeReasons.push(reason) }, true,
    )
    const degraded2 = toPiContext(
      { provider: 'anthropic', model: 'claude-test', messages: [degradedAssistant] },
      undefined, (reason) => { degradeReasons.push(reason) }, true,
    )
    expect(degraded2.messages[0]).toBe(degraded1.messages[0])
    expect(degradeReasons).toEqual([
      'invalid pi-ai replay state: unknown state kind',
      'invalid pi-ai replay state: unknown state kind',
    ])
  })

  it('immediately reflects mutations on unfrozen messages and tools without freezing caller inputs', () => {
    const mutableBlock = { type: 'text' as const, text: 'mutable v1' }
    const mutableUser: RequestMessage = { role: 'user', content: [mutableBlock] }
    const mutableTool: ToolSchema = {
      name: 'live_tool',
      description: 'live v1',
      parameters: { type: 'object', properties: { flag: { type: 'boolean' } } },
    }
    const mutableTools: ToolSchema[] = [mutableTool]

    const ctx1 = toPiContext({
      provider: 'anthropic',
      model: 'claude-test',
      system: 'sys',
      tools: mutableTools,
      messages: [mutableUser],
    })
    expect(isDeepFrozen(ctx1.tools)).toBe(false)
    expect(isDeepFrozen(ctx1.messages[0])).toBe(false)
    const bound1 = bindThinkingToPrefix(ctx1, 'anthropic-messages', new Map(), false, () => {})
    expect(bound1.digest).toBe(referenceDigest(ctx1))

    // Caller must still be able to mutate its unfrozen inputs in place.
    mutableBlock.text = 'mutable v2'
    mutableTool.description = 'live v2'
    mutableTools.push({ name: 'added_live', description: 'extra', parameters: { type: 'object' } })

    const ctx2 = toPiContext({
      provider: 'anthropic',
      model: 'claude-test',
      system: 'sys',
      tools: mutableTools,
      messages: [mutableUser],
    })
    const bound2 = bindThinkingToPrefix(ctx2, 'anthropic-messages', new Map(), false, () => {})
    expect(bound2.digest).toBe(referenceDigest(ctx2))
    expect(bound2.digest).not.toBe(bound1.digest)
  })
})
