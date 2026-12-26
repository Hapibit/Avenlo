import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { deepFreeze, isDeepFrozen, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  type StreamChunk,
  type TimedStreamChunk,
  type ToolCallId,
  assembleAssistantStream,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'

function pushRaw(accumulator: AssistantStreamAccumulator, time: number, chunk: unknown): TimedStreamChunk {
  return accumulator.push({ time, chunk: chunk as StreamChunk })
}

function oraclePush(time: number, chunk: unknown): TimedStreamChunk {
  const snapshot = snapshotJsonValue(chunk as StreamChunk)
  if (snapshot === undefined) throw new TypeError('Assistant stream chunk must be losslessly JSON-serializable')
  return deepFreeze({ time, chunk: snapshot })
}

function captureError(fn: () => void): { readonly name: string; readonly message: string } | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    if (error instanceof Error) return { name: error.name, message: error.message }
    return { name: typeof error, message: String(error) }
  }
}

describe('AssistantStreamAccumulator fast-path soundness', () => {
  it('matches slow-path freeze, isDeepFrozen, detachment, prototype, and key order for canonical deltas', () => {
    const textInput = { type: 'text-delta' as const, index: 0, text: 'hello' }
    const reasoningInput = { type: 'reasoning-delta' as const, index: 1, text: 'plan' }
    const toolNoNameInput = {
      type: 'tool-call-delta' as const,
      index: 2,
      id: brandString<ToolCallId>('call-1'),
      argumentsDelta: '{"a":',
    }
    const toolNamedInput = {
      type: 'tool-call-delta' as const,
      index: 2,
      id: brandString<ToolCallId>('call-1'),
      name: 'read_file',
      argumentsDelta: '1}',
    }

    const accumulator = new AssistantStreamAccumulator()
    const t1 = accumulator.push({ time: 100, chunk: textInput })
    const t2 = accumulator.push({ time: 105, chunk: reasoningInput })
    const t3 = accumulator.push({ time: 110, chunk: toolNoNameInput })
    const t4 = accumulator.push({ time: 115, chunk: toolNamedInput })

    // Mutating original inputs after push must not affect returned values or snapshots.
    textInput.text = 'mutated'
    reasoningInput.text = 'mutated'
    toolNoNameInput.argumentsDelta = 'mutated'
    toolNamedInput.name = 'mutated'
    toolNamedInput.argumentsDelta = 'mutated'

    for (const timed of [t1, t2, t3, t4]) {
      expect(Object.isFrozen(timed)).toBe(true)
      expect(Object.isFrozen(timed.chunk)).toBe(true)
      expect(isDeepFrozen(timed)).toBe(true)
      expect(isDeepFrozen(timed.chunk)).toBe(true)
      expect(Object.getPrototypeOf(timed)).toBe(Object.prototype)
      expect(Object.getPrototypeOf(timed.chunk)).toBe(Object.prototype)
    }

    expect(t1).toStrictEqual({ time: 100, chunk: { type: 'text-delta', index: 0, text: 'hello' } })
    expect(t2).toStrictEqual({ time: 105, chunk: { type: 'reasoning-delta', index: 1, text: 'plan' } })
    expect(t3).toStrictEqual({
      time: 110,
      chunk: { type: 'tool-call-delta', index: 2, id: 'call-1', argumentsDelta: '{"a":' },
    })
    expect(t4).toStrictEqual({
      time: 115,
      chunk: { type: 'tool-call-delta', index: 2, id: 'call-1', name: 'read_file', argumentsDelta: '1}' },
    })
    expect(Object.keys(t1.chunk)).toStrictEqual(['type', 'index', 'text'])
    expect(Object.keys(t2.chunk)).toStrictEqual(['type', 'index', 'text'])
    expect(Object.keys(t3.chunk)).toStrictEqual(['type', 'index', 'id', 'argumentsDelta'])
    expect(Object.keys(t4.chunk)).toStrictEqual(['type', 'index', 'id', 'name', 'argumentsDelta'])
  })

  it('normalizes null-prototype delta chunks identically to snapshotJsonValue', () => {
    const nullProtoChunk = Object.defineProperties(Object.create(null) as object, {
      type: { value: 'text-delta', enumerable: true, writable: true, configurable: true },
      index: { value: 0, enumerable: true, writable: true, configurable: true },
      text: { value: 'from-null-proto', enumerable: true, writable: true, configurable: true },
    })
    const expected = oraclePush(50, nullProtoChunk)
    const accumulator = new AssistantStreamAccumulator()
    const actual = pushRaw(accumulator, 50, nullProtoChunk)

    expect(actual).toStrictEqual(expected)
    expect(Object.isFrozen(actual)).toBe(true)
    expect(Object.isFrozen(actual.chunk)).toBe(true)
    expect(isDeepFrozen(actual)).toBe(true)
    expect(isDeepFrozen(actual.chunk)).toBe(true)
    expect(Object.getPrototypeOf(actual.chunk)).toBe(Object.prototype)
    expect(Object.keys(actual.chunk)).toStrictEqual(['type', 'index', 'text'])
  })

  it('preserves empty id and empty name tool-call-deltas as raw deep-frozen chunk records', () => {
    const accumulator = new AssistantStreamAccumulator()
    const emptyId = accumulator.push({
      time: 10,
      chunk: { type: 'tool-call-delta', index: 0, id: brandString<ToolCallId>(''), argumentsDelta: '{' },
    })
    const emptyName = accumulator.push({
      time: 11,
      chunk: {
        type: 'tool-call-delta',
        index: 0,
        id: brandString<ToolCallId>('call-1'),
        name: '',
        argumentsDelta: '}',
      },
    })

    for (const timed of [emptyId, emptyName]) {
      expect(Object.isFrozen(timed)).toBe(true)
      expect(Object.isFrozen(timed.chunk)).toBe(true)
      expect(isDeepFrozen(timed)).toBe(true)
      expect(isDeepFrozen(timed.chunk)).toBe(true)
    }
    expect(accumulator.snapshot()).toStrictEqual([
      { type: 'chunk', time: 10, chunk: { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{' } },
      { type: 'chunk', time: 11, chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', name: '', argumentsDelta: '}' } },
    ])
    expect(expandAssistantStream(accumulator.snapshot())).toStrictEqual([emptyId, emptyName])
  })

  it('rejects name: undefined on tool-call-delta identically to snapshotJsonValue', () => {
    const chunk = {
      type: 'tool-call-delta',
      index: 0,
      id: brandString<ToolCallId>('call-1'),
      name: undefined,
      argumentsDelta: '{}',
    }
    const accumulator = new AssistantStreamAccumulator()

    const actualError = captureError(() => { pushRaw(accumulator, 1, chunk) })
    const oracleError = captureError(() => { oraclePush(1, chunk) })

    expect(actualError).toStrictEqual(oracleError)
    expect(actualError?.message).toMatch(/losslessly JSON-serializable/)
    expect(accumulator.snapshot()).toStrictEqual([])
  })

  it.each([
    ['negative zero text index', { type: 'text-delta', index: -0, text: 'a' }, /losslessly JSON-serializable/],
    ['negative zero reasoning index', { type: 'reasoning-delta', index: -0, text: 'a' }, /losslessly JSON-serializable/],
    ['negative zero tool index (no name)', { type: 'tool-call-delta', index: -0, id: 'c', argumentsDelta: '' }, /losslessly JSON-serializable/],
    ['negative zero tool index (named)', { type: 'tool-call-delta', index: -0, id: 'c', name: 'n', argumentsDelta: '' }, /losslessly JSON-serializable/],
    ['NaN index', { type: 'text-delta', index: Number.NaN, text: 'a' }, /losslessly JSON-serializable/],
    ['Infinity index', { type: 'text-delta', index: Number.POSITIVE_INFINITY, text: 'a' }, /losslessly JSON-serializable/],
    ['negative index', { type: 'text-delta', index: -1, text: 'a' }, /text-delta index must be a non-negative safe integer/],
    ['fractional index', { type: 'reasoning-delta', index: 0.5, text: 'a' }, /reasoning-delta index must be a non-negative safe integer/],
    ['unsafe integer index', { type: 'tool-call-delta', index: Number.MAX_SAFE_INTEGER + 1, id: 'c', argumentsDelta: '' }, /tool-call-delta index must be a non-negative safe integer/],
    ['non-string text', { type: 'text-delta', index: 0, text: 42 }, /text-delta text must be a string/],
    ['non-string reasoning text', { type: 'reasoning-delta', index: 0, text: null }, /reasoning-delta text must be a string/],
    ['non-string tool id', { type: 'tool-call-delta', index: 0, id: 7, argumentsDelta: '' }, /tool-call-delta id must be a string/],
    ['non-string tool name', { type: 'tool-call-delta', index: 0, id: 'c', name: 7, argumentsDelta: '' }, /tool-call-delta name must be a string/],
    ['non-string tool argumentsDelta', { type: 'tool-call-delta', index: 0, id: 'c', argumentsDelta: {} }, /tool-call-delta argumentsDelta must be a string/],
    ['non-JSON text beats bad index', { type: 'text-delta', index: -1, text: () => undefined }, /losslessly JSON-serializable/],
    ['undefined text', { type: 'text-delta', index: 0, text: undefined }, /losslessly JSON-serializable/],
    ['undefined argumentsDelta', { type: 'tool-call-delta', index: 0, id: 'c', argumentsDelta: undefined }, /losslessly JSON-serializable/],
    ['bad index with name: undefined', { type: 'tool-call-delta', index: -1, id: 'c', name: undefined, argumentsDelta: '' }, /losslessly JSON-serializable/],
  ])('matches slow-path validation errors for %s', (_label, chunk, pattern) => {
    const accumulator = new AssistantStreamAccumulator()
    expect(() => pushRaw(accumulator, 1, chunk)).toThrow(pattern)
    expect(accumulator.snapshot()).toStrictEqual([])
  })

  it('rejects self-referential, 2-hop, and 2-hop getter circular delta fields', () => {
    const selfRef: Record<string, unknown> = { type: 'text-delta', index: 0, text: '' }
    selfRef.text = selfRef

    const twoHopChild: Record<string, unknown> = {}
    const twoHop: Record<string, unknown> = { type: 'tool-call-delta', index: 0, id: 'c', argumentsDelta: twoHopChild }
    twoHopChild.back = twoHop

    let cycleGetterReads = 0
    const getterTwoHopChild: Record<string, unknown> = {}
    const getterTwoHop = {
      type: 'text-delta',
      index: 0,
      get text(): unknown {
        cycleGetterReads += 1
        return getterTwoHopChild
      },
    }
    getterTwoHopChild.back = getterTwoHop

    const accumulator = new AssistantStreamAccumulator()
    expect(() => pushRaw(accumulator, 1, selfRef)).toThrow(/losslessly JSON-serializable/)
    expect(() => pushRaw(accumulator, 1, twoHop)).toThrow(/losslessly JSON-serializable/)
    expect(() => pushRaw(accumulator, 1, getterTwoHop)).toThrow(/losslessly JSON-serializable/)
    expect(cycleGetterReads).toBe(1)
  })

  it('falls through to slow path for extra keys, non-canonical key order, and cross-realm objects', () => {
    const accumulator = new AssistantStreamAccumulator()

    const extraChunk = { type: 'text-delta', index: 0, text: 'hi', extra: { nested: 1 } }
    const extraResult = pushRaw(accumulator, 1, extraChunk)
    expect(extraResult.chunk).toStrictEqual({ type: 'text-delta', index: 0, text: 'hi', extra: { nested: 1 } })
    expect(isDeepFrozen(extraResult)).toBe(true)
    expect(isDeepFrozen(extraResult.chunk)).toBe(true)
    const extraNested: unknown = Reflect.get(extraResult.chunk, 'extra')
    expect(Object.isFrozen(extraNested)).toBe(true)

    const reorderedChunk = { text: 'reordered', index: 0, type: 'text-delta' }
    const reorderedResult = pushRaw(accumulator, 2, reorderedChunk)
    expect(Object.keys(reorderedResult.chunk)).toStrictEqual(['text', 'index', 'type'])
    expect(isDeepFrozen(reorderedResult)).toBe(true)
    expect(isDeepFrozen(reorderedResult.chunk)).toBe(true)

    const crossRealm = vm.runInNewContext('({ type: "text-delta", index: 0, text: "cross-realm" })') as StreamChunk
    const crossRealmResult = accumulator.push({ time: 3, chunk: crossRealm })
    expect(crossRealmResult.chunk).toStrictEqual({ type: 'text-delta', index: 0, text: 'cross-realm' })
    expect(isDeepFrozen(crossRealmResult)).toBe(true)
    expect(isDeepFrozen(crossRealmResult.chunk)).toBe(true)

    expect(accumulator.snapshot()).toStrictEqual([
      { type: 'text-chunks', time0: 1, index: 0, dt: [1, 1], texts: ['hi', 'reordered', 'cross-realm'] },
    ])
  })

  it('rejects custom prototypes, Symbol keys, non-enumerable properties, and disguised arrays', () => {
    class CustomDelta {
      type = 'text-delta' as const
      index = 0
      text = 'custom'
    }

    const withSymbol = { type: 'text-delta', index: 0, text: 'sym', [Symbol('tag')]: 1 }
    const withHidden = { type: 'text-delta', index: 0, text: 'hidden' }
    Object.defineProperty(withHidden, 'secret', { value: 1, enumerable: false })

    const nonEnumText = { type: 'text-delta', index: 0 }
    Object.defineProperty(nonEnumText, 'text', { value: 'hidden', enumerable: true })
    Object.defineProperty(nonEnumText, 'type', { value: 'text-delta', enumerable: false })

    const disguisedArray: unknown[] = []
    Object.setPrototypeOf(disguisedArray, Object.prototype)

    const accumulator = new AssistantStreamAccumulator()
    for (const candidate of [new CustomDelta(), withSymbol, withHidden, nonEnumText, disguisedArray, undefined]) {
      expect(() => pushRaw(accumulator, 1, candidate)).toThrow(/losslessly JSON-serializable/)
    }
    expect(() => pushRaw(accumulator, 1, null)).toThrow(TypeError)
    expect(() => pushRaw(accumulator, 1, 42)).toThrow(/unreachable variant/)
    expect(() => pushRaw(accumulator, 1, [])).toThrow(/unreachable variant/)
    expect(accumulator.snapshot()).toStrictEqual([])
  })

  it('invokes getters strictly once without eager later-field reads, and respects Proxy traps', () => {
    let validReads = 0
    const validGetterChunk = {
      type: 'text-delta' as const,
      index: 0,
      get text(): string {
        validReads += 1
        return validReads === 1 ? 'once' : 'second-read'
      },
    }

    const accumulator = new AssistantStreamAccumulator()
    const result = accumulator.push({ time: 10, chunk: validGetterChunk })
    expect(validReads).toBe(1)
    expect(isDeepFrozen(result)).toBe(true)
    expect(isDeepFrozen(result.chunk)).toBe(true)
    expect(result.chunk).toStrictEqual({ type: 'text-delta', index: 0, text: 'once' })
    // Reading the detached frozen chunk again must not invoke the original getter.
    expect((result.chunk as { text: string }).text).toBe('once')
    expect(validReads).toBe(1)

    let invalidReads = 0
    const invalidGetterChunk = {
      type: 'text-delta',
      index: 0,
      get text(): unknown {
        invalidReads += 1
        return 123
      },
    }
    expect(() => pushRaw(accumulator, 11, invalidGetterChunk)).toThrow(/text-delta text must be a string/)
    expect(invalidReads).toBe(1)

    // raw.type getter flipping from 'unknown-type' to 'text-delta' must only be read once.
    let flippingTypeReads = 0
    const flippingTypeChunk = {
      get type(): string {
        flippingTypeReads += 1
        return flippingTypeReads === 1 ? 'unknown-type' : 'text-delta'
      },
      index: 0,
      text: 'should-fail-on-first-read',
    }
    expect(() => pushRaw(accumulator, 12, flippingTypeChunk)).toThrow(/unreachable variant/)
    expect(flippingTypeReads).toBe(1)

    // Non-JSON index must short-circuit before reading later getter fields.
    let laterTextReads = 0
    const eagerOrderChunk = {
      type: 'text-delta',
      index: Number.NaN,
      get text(): string {
        laterTextReads += 1
        throw new Error('BOOM')
      },
    }
    expect(() => pushRaw(accumulator, 13, eagerOrderChunk)).toThrow(/losslessly JSON-serializable/)
    expect(laterTextReads).toBe(0)

    // TimedStreamChunk outer getters must also be read at most once on both fast and fallback paths.
    let outerTimeReads = 0
    let outerChunkReads = 0
    const timedWithGetters: TimedStreamChunk = {
      get time(): number {
        outerTimeReads += 1
        return 14
      },
      get chunk(): StreamChunk {
        outerChunkReads += 1
        return { type: 'text-delta', index: 0, text: 'from-outer-getter' }
      },
    }
    const outerFastResult = accumulator.push(timedWithGetters)
    expect(outerTimeReads).toBe(1)
    expect(outerChunkReads).toBe(1)
    expect(isDeepFrozen(outerFastResult)).toBe(true)
    expect(outerFastResult.chunk).toStrictEqual({ type: 'text-delta', index: 0, text: 'from-outer-getter' })

    let fallbackTimeReads = 0
    let fallbackChunkReads = 0
    const fallbackTimedWithGetters: TimedStreamChunk = {
      get time(): number {
        fallbackTimeReads += 1
        return 15
      },
      get chunk(): StreamChunk {
        fallbackChunkReads += 1
        return { text: 'reordered-outer', index: 0, type: 'text-delta' }
      },
    }
    const outerFallbackResult = accumulator.push(fallbackTimedWithGetters)
    expect(fallbackTimeReads).toBe(1)
    expect(fallbackChunkReads).toBe(1)
    expect(outerFallbackResult.chunk).toStrictEqual({ text: 'reordered-outer', index: 0, type: 'text-delta' })

    // Proxy chunks must fall back cleanly without bypassing get traps or triggering duplicate traps.
    let proxyGetReads = 0
    const proxyTarget: StreamChunk = { type: 'text-delta', index: 0, text: 'target-value' }
    const proxied = new Proxy(proxyTarget, {
      get(target, property, receiver): unknown {
        if (property === 'text') {
          proxyGetReads += 1
          return 'proxied-value'
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const proxyResult = accumulator.push({ time: 16, chunk: proxied })
    expect(proxyGetReads).toBe(1)
    expect(isDeepFrozen(proxyResult)).toBe(true)
    expect(isDeepFrozen(proxyResult.chunk)).toBe(true)
    expect(proxyResult.chunk).toStrictEqual({ type: 'text-delta', index: 0, text: 'proxied-value' })
  })

  it('round-trips push -> snapshot -> expandAssistantStream and assembleAssistantStream across all delta shapes', () => {
    const chunks: readonly TimedStreamChunk[] = [
      { time: 1_000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
      { time: 1_001, chunk: { type: 'reasoning-delta', index: 0, text: 'step ' } },
      { time: 1_004, chunk: { type: 'reasoning-delta', index: 0, text: 'one' } },
      { time: 1_005, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'step one' } } },
      { time: 1_006, chunk: { type: 'block-start', index: 1, blockType: 'text' } },
      { time: 1_007, chunk: { type: 'text-delta', index: 1, text: '' } },
      { time: 1_009, chunk: { type: 'text-delta', index: 1, text: 'hello ' } },
      { time: 1_012, chunk: { type: 'text-delta', index: 1, text: 'world' } },
      { time: 1_013, chunk: { type: 'block-end', index: 1, block: { type: 'text', text: 'hello world' } } },
      {
        time: 1_014,
        chunk: { type: 'tool-call-delta', index: 2, id: brandString<ToolCallId>('tc-1'), name: 'search', argumentsDelta: '{' },
      },
      {
        time: 1_018,
        chunk: { type: 'tool-call-delta', index: 2, id: brandString<ToolCallId>('tc-1'), name: 'search', argumentsDelta: '"q":' },
      },
      {
        time: 1_020,
        chunk: { type: 'tool-call-delta', index: 2, id: brandString<ToolCallId>('tc-1'), argumentsDelta: '"a"' },
      },
      {
        time: 1_025,
        chunk: { type: 'tool-call-delta', index: 2, id: brandString<ToolCallId>('tc-1'), argumentsDelta: '}' },
      },
      {
        time: 1_026,
        chunk: { type: 'tool-call-delta', index: 3, id: brandString<ToolCallId>(''), argumentsDelta: '{}' },
      },
      {
        time: 1_027,
        chunk: { type: 'tool-call-delta', index: 4, id: brandString<ToolCallId>('tc-empty-name'), name: '', argumentsDelta: '{}' },
      },
      { time: 1_030, chunk: { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } } },
      { time: 1_031, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
    ]

    const accumulator = new AssistantStreamAccumulator()
    const pushed = chunks.map(item => accumulator.push(item))
    const snapshot = accumulator.snapshot()
    const expanded = expandAssistantStream(snapshot)

    expect(pushed).toStrictEqual(chunks)
    expect(expanded).toStrictEqual(chunks)

    const fromExpanded = new BlockAssembler()
    for (const item of expanded) fromExpanded.push(item.chunk)
    const fromCompact = assembleAssistantStream(snapshot)

    expect(fromCompact.blocks()).toStrictEqual(fromExpanded.blocks())
    expect(fromCompact.usage).toStrictEqual(fromExpanded.usage)
    expect(fromCompact.finish).toStrictEqual(fromExpanded.finish)
  })
})
