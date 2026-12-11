import { describe, expect, expectTypeOf, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AssistantStreamAccumulator, createAssistantMessage, createUserMessage, createSystemMessage, ToolCallId, createMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset, SessionSeq, canonicalHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader, SessionEvent, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { TokenMeasurement, TokenMeterConfig } from '@deepseek-ai/dsh-token-meter'
import { estimateTextTokens } from '@deepseek-ai/dsh-token-meter/estimate'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

function header(model: string, extras: Omit<EpochHeader, 'config'> = {}): EpochHeader {
  return canonicalHeader({ config: { provider: 'mock', model }, ...extras })
}

function textMessage(text: string, role: 'user' | 'assistant' = 'user'): Message {
  return role === 'assistant'
    ? createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'mock', model: 'mock' } })
    : createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function appendHeader(session: Session, value: EpochHeader): void {
  session.append('request/header', { header: value, reason: 'initial' })
}

/** Append the rendered system prompt as surface node 0, the way the loop does. */
function appendSystem(session: Session, text: string): SessionSeqType {
  return session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(text),
  }, { surfaceOp: 'append' }).seq
}

/** Replace the system node in place, the way the loop does when the rendered prompt changes. */
function replaceSystem(session: Session, node: SessionSeqType, text: string): SessionSeqType {
  return session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(text),
  }, { surfaceOp: { op: 'replace', startSeq: node, endSeq: node }, sourceEventSeqs: [node] }).seq
}

const READ_TOOL = { name: 'read', description: 'read', parameters: { type: 'object' as const } }

/** Inject malformed persisted history after the live append boundary for defensive replay tests. */
function appendUnchecked(session: Session, event: SessionEvent): void {
  const log = (session as unknown as { log: SessionEvent[] }).log
  log.push(event)
}

interface SuccessfulCallOptions {
  turn?: number
  step?: number
  providerText?: string
  durableText?: string
  usage?: TokenUsage
}

function appendSuccessfulCall(
  session: Session,
  value: EpochHeader,
  options: SuccessfulCallOptions = {},
): void {
  const turn = options.turn ?? 1
  const step = options.step ?? 1
  const providerText = options.providerText ?? 'provider answer'
  const durableText = options.durableText ?? providerText
  session.append('step/start', { turn, step })
  appendHeader(session, value)

  const chunks = [
    { type: 'block-start' as const, index: 0, blockType: 'text' as const },
    { type: 'text-delta' as const, index: 0, text: providerText },
    { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: providerText } },
    ...options.usage === undefined ? [] : [{ type: 'usage' as const, usage: options.usage }],
    { type: 'finish' as const, reason: { kind: 'stop' as const } },
  ]
  const accumulator = new AssistantStreamAccumulator()
  for (const [index, chunk] of chunks.entries()) accumulator.push({ time: index, chunk })
  session.append('assistant/message', {
    stream: [...accumulator.snapshot()],
    turn,
    step,
    message: createMessage({
      role: 'assistant',
      content: durableText.length === 0 ? [] : [{ type: 'text', text: durableText }],
      source: {
        kind: 'model',
        ...{
          provider: value.config.provider,
          model: value.config.model,
        },
      },
    }),
    ...options.usage === undefined ? {} : { usage: options.usage },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
}

function meter(config: TokenMeterConfig = {}): TokenMeter {
  const ctx = new Context()
  // The registry is a required injection of the service (its three projection
  // units register in the constructor); mount it synchronously.
  new SessionProjectionRegistry(ctx)
  return new TokenMeter(ctx, config)
}

function expectSurfaceTotal(measurement: TokenMeasurement): void {
  expect(measurement.nodes.reduce((total, node) => total + node.tokens, 0))
    .toBe(measurement.surfaceTokens)
}

describe('TokenMeter configuration and registration', () => {
  it('exposes an empty public configuration type', () => {
    expectTypeOf<{}>().toExtend<TokenMeterConfig>()
    expectTypeOf<{ contextWindow: number }>().not.toExtend<TokenMeterConfig>()
  })

  it.each(['models', 'contextWindow', 'contextWidow'])(
    'rejects stale or unknown top-level config key %s',
    (key) => {
      expect(() => meter({ [key]: {} } as TokenMeterConfig))
        .toThrow(`TokenMeterConfig: unknown key "${key}"`)
    },
  )

  it('registers and unregisters ctx.tokenMeter with its plugin fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = await ctx.plugin(TokenMeter)
    expect(ctx.get('tokenMeter')).toBeInstanceOf(TokenMeter)
    await fiber.dispose()
    expect(ctx.get('tokenMeter')).toBeUndefined()
  })
})

describe('TokenMeter pricing', () => {
  it('prices every built-in content shape and merge-extended blocks with one fixed heuristic', () => {
    const service = meter()
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'abcd' },
      { type: 'reasoning', text: 'ab' },
      { type: 'tool-call', id: ToolCallId('c'), name: 'read', arguments: '{"x":1}' },
      { type: 'text', text: 'xy' },
      { type: 'future-block', payload: 'abcd' } as unknown as ContentBlock,
    ]
    const estimated = service.estimateMessage(createMessage({
      role: 'assistant', content: blocks,
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }))
    expect(estimated).toBeGreaterThan(30)
    expect(service.estimateMessage(textMessage('abcd'))).toBe(9)
  })

  it('returns a detached deeply immutable empty measurement', () => {
    const service = meter()
    const session = Session.create(SessionId('empty'))
    const result = service.measure(session)
    expect(result).toEqual({
      logRevision: 0,
      baseline: { kind: 'none', tokens: 0 },
      surfaceDeltaTokens: 0,
      totalTokens: 0,
      surfaceTokens: 0,
      nodes: [],
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.baseline)).toBe(true)
    expect(Object.isFrozen(result.nodes)).toBe(true)
    expectSurfaceTotal(result)
    expect(() => {
      ;(result as { totalTokens: number }).totalTokens = 1
    }).toThrow(TypeError)
  })

  it('keeps an earlier unified snapshot detached from later replay', () => {
    const service = meter()
    const session = Session.create(SessionId('detached'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const snapshot = service.measure(session)
    const snapshotCopy = structuredClone(snapshot)
    expect(Object.isFrozen(snapshot.nodes)).toBe(true)
    expect(Object.isFrozen(snapshot.nodes[0])).toBe(true)
    expectSurfaceTotal(snapshot)
    expect(() => {
      ;(snapshot.nodes as Array<{ seq: SessionSeqType; tokens: number; heuristicTokens: number }>)
        .push({ seq: SessionSeq(99), tokens: 1, heuristicTokens: 1 })
    }).toThrow(TypeError)
    expect(() => {
      ;(snapshot.nodes[0] as { seq: number; tokens: number }).tokens = 1
    }).toThrow(TypeError)

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const advanced = service.measure(session)
    expect(advanced.logRevision).toBe(2)
    expect(advanced.nodes).toHaveLength(2)
    expectSurfaceTotal(advanced)
    expect(snapshot).toEqual(snapshotCopy)
    expect(snapshot.logRevision).toBe(1)
    expect(snapshot.nodes).toHaveLength(1)
  })

  it('prices tools, the system node, and the surface when no reusable usage exists', () => {
    const service = meter()
    const session = Session.create(SessionId('heuristic'))
    appendSystem(session, 'system')
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendHeader(session, header('deepseek-v4-flash', { tools: [READ_TOOL] }))
    const result = service.measure(session)
    expect(result.baseline.kind).toBe('estimated')
    expect(result.totalTokens).toBeGreaterThan(result.surfaceTokens)
    expect(result.logRevision).toBe(session.snapshotEvents().length)
    expectSurfaceTotal(result)
  })

  it('prices the system node as surface node 0 and follows its in-place replacement', () => {
    const service = meter()
    const session = Session.create(SessionId('system-node'))
    const first = appendSystem(session, 'You are terse.')
    const question = createUserMessage({
      content: [{ type: 'text', text: 'question' }],
      source: { kind: 'user' },
    })
    session.append('user/message', question, { surfaceOp: 'append' })
    const before = service.measure(session)
    // 'You are terse.' prices to 8 (4 text + 4 role) with no block overhead.
    expect(before.nodes[0]).toEqual({ seq: first, tokens: 8, heuristicTokens: 8 })
    expect(before.surfaceTokens).toBe(8 + service.estimateMessage(question))
    expectSurfaceTotal(before)

    const longer = 'You are terse and answer in one line.'
    const second = replaceSystem(session, first, longer)
    const replaced = service.measure(session)
    expect(replaced.nodes).toHaveLength(2)
    expect(replaced.nodes[0]).toEqual({
      seq: second,
      tokens: Math.ceil(longer.length / 4) + 4,
      heuristicTokens: Math.ceil(longer.length / 4) + 4,
    })
    expectSurfaceTotal(replaced)

    // An empty prompt keeps the head position at zero price.
    const cleared = replaceSystem(session, second, '')
    const emptied = service.measure(session)
    expect(emptied.nodes[0]).toEqual({ seq: cleared, tokens: 0, heuristicTokens: 0 })
    expect(emptied.surfaceTokens).toBe(service.estimateMessage(question))
  })

  it('keeps request-header overrides out of the returned surface', () => {
    const service = meter()
    const session = Session.create(SessionId('override-surface'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const logged = service.measure(session)
    const overridden = service.measure(session, header('another-model', {
      tools: [{ ...READ_TOOL, description: 'large override '.repeat(100) }],
    }))
    expect(overridden.totalTokens).toBeGreaterThan(logged.totalTokens)
    expect(overridden.surfaceTokens).toBe(logged.surfaceTokens)
    expect(overridden.nodes).toEqual(logged.nodes)
    expectSurfaceTotal(overridden)
  })
})

describe('replay anchors and surface folds', () => {
  const USAGE: TokenUsage = {
    inputTokens: 20,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    outputTokens: 7,
    reasoningTokens: 6,
  }

  it('uses disjoint provider usage and signed durable-output rewrites', () => {
    const service = meter()
    const session = Session.create(SessionId('usage'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'before' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    appendSuccessfulCall(session, header('deepseek-v4-flash'), {
      providerText: 'short',
      durableText: 'a much longer rewritten durable assistant answer',
      usage: USAGE,
    })
    const result = service.measure(session)
    expect(result.baseline).toMatchObject({ kind: 'usage', tokens: 34, usage: USAGE })
    expect(result.surfaceDeltaTokens).toBeGreaterThan(0)
    expect(result.totalTokens).toBe(34 + result.surfaceDeltaTokens)
    expect(() => {
      ;((result.baseline as { usage: { inputTokens: number } }).usage.inputTokens) = 1
    }).toThrow(TypeError)
  })

  it('selects a heuristic anchor when provider usage would undercut its scale', () => {
    const service = meter()
    const session = Session.create(SessionId('low-usage-anchor'))
    appendSystem(session, 'system context')
    appendSuccessfulCall(session, header('deepseek-v4-flash'), {
      providerText: 'abcd'.repeat(512),
      usage: { inputTokens: 20, outputTokens: 7 },
    })

    const anchored = service.measure(session)
    expect(anchored.baseline.kind).toBe('estimated')
    const assistant = anchored.nodes[1]!.seq
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'short' }],
      source: { kind: 'test' },
    }), {
      surfaceOp: { op: 'replace', startSeq: assistant, endSeq: assistant },
      sourceEventSeqs: [assistant],
    })

    const shrunken = service.measure(session)
    expect(27 + shrunken.surfaceDeltaTokens).toBeLessThan(0)
    expect(shrunken.totalTokens).toBeGreaterThan(0)
    expect(shrunken.totalTokens).toBe(service.measure(
      session,
      header('different-model'),
    ).totalTokens)
  })

  it('uses an estimated anchor when provider usage is absent', () => {
    const service = meter()
    const session = Session.create(SessionId('missing-usage'))
    appendSuccessfulCall(session, header('deepseek-v4-flash'), {
      providerText: 'provider',
      durableText: 'rewritten',
    })
    const anchored = service.measure(session)
    expect(anchored.baseline.kind).toBe('estimated')
    expect(anchored.surfaceDeltaTokens).toBe(0)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'later' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const advanced = service.measure(session)
    expect(advanced.surfaceDeltaTokens).toBeGreaterThan(0)
  })

  it('keeps only the latest successful request anchor across model switches', () => {
    const service = meter()
    const session = Session.create(SessionId('switch'))
    const alphaHeader = header('alpha', { tools: [READ_TOOL] })
    appendSuccessfulCall(session, alphaHeader, { usage: USAGE, providerText: 'alpha' })
    expect(service.measure(session).baseline).toMatchObject({ kind: 'usage', tokens: 34 })

    appendSuccessfulCall(session, header('beta'), {
      turn: 1,
      step: 2,
      usage: { inputTokens: 100, outputTokens: 50 },
      providerText: 'beta response',
    })
    expect(service.measure(session).baseline).toMatchObject({ kind: 'usage', tokens: 150 })

    appendHeader(session, alphaHeader)
    const switchedBack = service.measure(session)
    expect(switchedBack.baseline.kind).toBe('estimated')
    expect(switchedBack.surfaceDeltaTokens).toBe(0)
  })

  it('invalidates usage for any canonical envelope change or explicit override', () => {
    const service = meter()
    const session = Session.create(SessionId('envelope'))
    const anchoredHeader = header('deepseek-v4-flash')
    appendSuccessfulCall(session, anchoredHeader, { usage: USAGE })
    expect(service.measure(session, { ...anchoredHeader, tools: [] }).baseline.kind).toBe('usage')
    expect(service.measure(session, header('deepseek-v4-pro')).baseline.kind)
      .toBe('estimated')
    expect(service.measure(session, {
      ...anchoredHeader,
      config: { ...anchoredHeader.config, temperature: 0.2 },
    }).baseline.kind).toBe('estimated')
    expect(service.measure(session, { ...anchoredHeader, tools: [READ_TOOL] }).baseline.kind)
      .toBe('estimated')
  })

  it('folds the latest full header snapshot into the effective envelope', () => {
    const session = Session.create(SessionId('header-snapshot'))
    appendHeader(session, header('deepseek-v4-flash'))
    session.append('request/header', {
      header: header('deepseek-v4-pro'),
      reason: 'change',
    })
    const result = meter().measure(session)
    expect(result.baseline.kind).toBe('estimated')
    expect(result.logRevision).toBe(2)
  })

  it('replays seeded append and replace operations with signed deltas', () => {
    const service = meter()
    const original = Session.create(SessionId('surface-original'))
    appendSuccessfulCall(original, header('deepseek-v4-flash'), {
      usage: USAGE,
      providerText: 'long provider answer '.repeat(100),
    })
    original.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'new tail' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const seeded = Session.create(SessionId('surface-seeded'), original.snapshotEvents())
    const before = service.measure(seeded)
    expect(before.nodes).toHaveLength(2)
    expect(before.surfaceDeltaTokens).toBeGreaterThan(0)
    expectSurfaceTotal(before)

    const first = seeded.surface.nodes[0]!
    seeded.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'test' },
    }), { surfaceOp: { op: 'replace', startSeq: first, endSeq: first }, sourceEventSeqs: [first] })
    const after = service.measure(seeded)
    expect(after.nodes).toHaveLength(2)
    expect(after.nodes[0]!.seq).toBe(seeded.snapshotEvents().length - 1)
    expect(after.logRevision).toBe(seeded.snapshotEvents().length)
    expect(Object.isFrozen(after.nodes)).toBe(true)
    expect(Object.isFrozen(after.nodes[0])).toBe(true)
    expect(after.surfaceDeltaTokens).toBeLessThan(0)
    expectSurfaceTotal(after)
    expect(before.nodes).toHaveLength(2)
    // The earlier snapshot still reports the log it measured: seed + boundary.
    expect(before.logRevision).toBe(original.snapshotEvents().length + 1)
    expect(before.surfaceDeltaTokens).toBeGreaterThan(0)
  })

  it('prices an empty assistant surface anchor as zero', () => {
    const session = Session.create(SessionId('empty-assistant'))
    appendSuccessfulCall(session, header('deepseek-v4-flash'), {
      providerText: '',
      durableText: '',
    })
    const measurement = meter().measure(session)
    const assistant = session.snapshotEvents().find(event => event.type === 'assistant/message')!
    expect(measurement.nodes).toEqual([{ seq: assistant.seq, tokens: 0, heuristicTokens: 0 }])
    expect(measurement.surfaceTokens).toBe(0)
    expectSurfaceTotal(measurement)
  })
})

describe('malformed replay and listener lifecycle', () => {
  function expectRepeatedFailure(service: TokenMeter, session: Session, pattern: RegExp): void {
    expect(() => service.measure(session)).toThrow(pattern)
    expect(() => service.measure(session)).toThrow(pattern)
  }

  it('rejects an assistant without its step boundary transactionally', () => {
    const session = Session.create(SessionId('bad-step'))
    appendHeader(session, header('deepseek-v4-flash'))
    session.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'bad' }],
        source: {
          kind: 'model',
          ...{ provider: 'mock', model: 'deepseek-v4-flash' },
        },
      }),
    }, { surfaceOp: 'append' })
    expectRepeatedFailure(meter(), session, /no matching step\/start/)
  })

  it('leaves the priced surface uncommitted when a later validation step rejects the event', () => {
    // A valid append plan whose anchor validation throws: only commit
    // ordering keeps the surface from double-counting across retries.
    const session = Session.create(SessionId('bad-step-surface'))
    appendHeader(session, header('deepseek-v4-flash'))
    session.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'planned but never committed' }],
        source: {
          kind: 'model',
          ...{ provider: 'mock', model: 'deepseek-v4-flash' },
        },
      }),
    }, { surfaceOp: 'append' })
    const service = meter()
    const states = (service as unknown as {
      states: WeakMap<Session, { surface: unknown[] }>
    }).states
    expectRepeatedFailure(service, session, /no matching step\/start/)
    const state = states.get(session)
    expect(state?.surface).toEqual([])
  })

  it('clears completed step boundaries and rejects overlapping or late step events', () => {
    const overlapping = Session.create(SessionId('overlapping-step'))
    overlapping.append('step/start', { turn: 1, step: 1 })
    overlapping.append('step/start', { turn: 1, step: 2 })
    expectRepeatedFailure(
      meter(),
      overlapping,
      /arrived before turn 1\/step 1 ended/,
    )

    const late = Session.create(SessionId('late-assistant'))
    late.append('step/start', { turn: 1, step: 1 })
    appendHeader(late, header('deepseek-v4-flash'))
    late.append('step/end', { turn: 1, step: 1 })
    late.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [],
        source: {
          kind: 'model',
          ...{ provider: 'mock', model: 'deepseek-v4-flash' },
        },
      }),
    }, { surfaceOp: 'append' })
    expectRepeatedFailure(
      meter(),
      late,
      /no matching step\/start/,
    )

    const mismatchedEnd = Session.create(SessionId('mismatched-end'))
    mismatchedEnd.append('step/start', { turn: 1, step: 1 })
    mismatchedEnd.append('step/end', { turn: 1, step: 2 })
    expectRepeatedFailure(
      meter(),
      mismatchedEnd,
      /step\/end .* no matching step\/start/,
    )
  })

  it('does not partially apply a malformed assistant replacement', () => {
    const session = Session.create(SessionId('transactional-replace'))
    const head = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'head' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    appendHeader(session, header('deepseek-v4-flash'))
    appendUnchecked(session, {
      type: 'assistant/message',
      seq: SessionSeq(session.seq),
      time: 0,
      data: {
        stream: [],
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: 'replacement' }],
          source: {
            kind: 'model',
            ...{ provider: 'mock', model: 'deepseek-v4-flash' },
          },
        }),
      },
      surfaceOp: { op: 'replace', startSeq: head, endSeq: head },
    })
    expectRepeatedFailure(
      meter(),
      session,
      /no matching step\/start/,
    )
  })

  it('rejects corrupt replacement ranges without advancing the replay cursor', () => {
    const session = Session.create(SessionId('bad-replace'))
    const head = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'head' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    appendUnchecked(session, {
      type: 'user/message',
      seq: SessionSeq(session.seq),
      time: 0,
      data: createUserMessage({
        content: [{ type: 'text', text: 'bad' }],
        source: { kind: 'user' },
      }),
      surfaceOp: { op: 'replace', startSeq: SessionSeq(99), endSeq: SessionSeq(99) },
      sourceEventSeqs: [head],
    })
    expectRepeatedFailure(meter(), session, /invalid current range/)
  })

  it('handles earlier-reader catch-up, eager observation, and service reload', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    let activeMeter: TokenMeter | undefined
    const revisions: number[] = []
    ctx.on('session/event', (session) => {
      if (activeMeter !== undefined) revisions.push(activeMeter.measure(session).logRevision)
    })
    const firstFiber = await ctx.plugin(TokenMeter)
    activeMeter = ctx.tokenMeter
    const session = ctx.sessions.create(SessionId('listener-order'), { seed: [{
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    }] })
    activeMeter.measure(session)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'one' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // Seed, end-seed, then one live append. Only the last event published:
    // end-seed predates store attachment, like the seed.
    expect(revisions).toEqual([3])
    expect(activeMeter.measure(session).logRevision).toBe(3)

    await firstFiber.dispose()
    const secondFiber = await ctx.plugin(TokenMeter)
    activeMeter = ctx.tokenMeter
    expect(activeMeter.measure(session).logRevision).toBe(3)
    await secondFiber.dispose()
  })

  it('retains heuristicTokens for append-only main-session runtime-context snapshots to align with agent requests', () => {
    const service = meter()
    const session = Session.create(SessionId('runtime-context-main-append-only'))
    const env = header('deepseek-v4-flash')

    const userMsg = createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    })
    session.append('user/message', userMsg, { surfaceOp: 'append' })

    const rc1Msg = createUserMessage({
      content: [{ type: 'text', text: 'runtime context snapshot one with initial state' }],
      source: { kind: 'runtime-context' },
    })
    const rc1Seq = session.append('user/message', rc1Msg, { surfaceOp: 'append' }).seq
    const rc1Tokens = service.estimateMessage(rc1Msg)

    appendSuccessfulCall(session, env, {
      turn: 1,
      step: 1,
      providerText: 'ok',
      usage: { inputTokens: 200, outputTokens: 20 },
    })
    const anchored = service.measure(session)
    expect(anchored.baseline.kind).toBe('usage')
    expect(anchored.baseline.tokens).toBe(220)
    expect(anchored.surfaceDeltaTokens).toBe(0)
    expectSurfaceTotal(anchored)

    const rc2Msg = createUserMessage({
      content: [{ type: 'text', text: 'runtime context snapshot two with updated selection and extra details' }],
      source: { kind: 'runtime-context' },
    })
    const rc2Seq = session.append('user/message', rc2Msg, { surfaceOp: 'append' }).seq
    const rc2Tokens = service.estimateMessage(rc2Msg)

    const rc3Msg = createUserMessage({
      content: [{ type: 'text', text: 'runtime context snapshot three compact' }],
      source: { kind: 'runtime-context' },
    })
    const rc3Seq = session.append('user/message', rc3Msg, { surfaceOp: 'append' }).seq
    const rc3Tokens = service.estimateMessage(rc3Msg)

    const afterAppends = service.measure(session)
    expectSurfaceTotal(afterAppends)

    const bySeq = new Map(afterAppends.nodes.map(node => [node.seq, node]))
    expect(bySeq.get(rc1Seq)).toEqual({ seq: rc1Seq, tokens: rc1Tokens, heuristicTokens: rc1Tokens })
    expect(bySeq.get(rc2Seq)).toEqual({ seq: rc2Seq, tokens: rc2Tokens, heuristicTokens: rc2Tokens })
    expect(bySeq.get(rc3Seq)).toEqual({ seq: rc3Seq, tokens: rc3Tokens, heuristicTokens: rc3Tokens })

    // Main sessions keep all historical runtime-context snapshots append-only for KV prefix cache reuse.
    expect(afterAppends.surfaceTokens).toBe(anchored.surfaceTokens + rc2Tokens + rc3Tokens)
    expect(afterAppends.surfaceDeltaTokens).toBe(rc2Tokens + rc3Tokens)
    expect(afterAppends.totalTokens).toBe(220 + rc2Tokens + rc3Tokens)
  })

  it('prevents contextBreakdown.messageTokens leak when compacting multiple main-session runtime-context snapshots', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    try {
      const session = ctx.sessions.create(SessionId('runtime-context-compaction-no-leak'))
      const systemSeq = appendSystem(session, 'system prompt')
      const u1Seq = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'first turn question' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' }).seq
      const rc1Seq = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'runtime context snapshot one with dynamic pet and companion status' }],
        source: { kind: 'runtime-context' },
      }), { surfaceOp: 'append' }).seq
      const rc2Seq = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'runtime context snapshot two with updated graph selection details' }],
        source: { kind: 'runtime-context' },
      }), { surfaceOp: 'append' }).seq
      const rc3Seq = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'runtime context snapshot three right before compaction' }],
        source: { kind: 'runtime-context' },
      }), { surfaceOp: 'append' }).seq
      const tailUserMsg = createUserMessage({
        content: [{ type: 'text', text: 'kept tail user turn' }],
        source: { kind: 'user' },
      })
      session.append('user/message', tailUserMsg, { surfaceOp: 'append' })

      const measured = ctx.tokenMeter.measure(session)
      const startIdx = measured.nodes.findIndex(node => node.seq === u1Seq)
      const endIdx = measured.nodes.findIndex(node => node.seq === rc3Seq)
      const shadowed = measured.nodes.slice(startIdx, endIdx + 1)
      expect(shadowed.map(node => node.seq)).toEqual([u1Seq, rc1Seq, rc2Seq, rc3Seq])

      // Mirror compaction-basic/src/region.ts: shadowedTokenCount sums node.heuristicTokens across the span.
      const shadowedTokenCount = shadowed.reduce((total, node) => total + node.heuristicTokens, 0)
      session.append('compaction/summary', {
        compactionId: CompactionId('rc-no-leak'),
        summary: [{ type: 'text', text: 'compact summary' }],
        shadowedRange: { start: u1Seq, end: rc3Seq },
        shadowedSeqs: shadowed.map(node => node.seq),
        shadowedTokenCount,
        provider: 'mock',
        model: 'mock',
      })
      const checkpointMsg = createUserMessage({
        content: [{ type: 'text', text: 'compact summary' }],
        source: { kind: 'user' },
      })
      session.append('user/message', checkpointMsg, {
        surfaceOp: { op: 'replace', startSeq: u1Seq, endSeq: rc3Seq },
        sourceEventSeqs: shadowed.map(node => node.seq),
      })

      const afterMeasure = ctx.tokenMeter.measure(session)
      const breakdown = ctx.sessionProjections.snapshot(session).values.contextBreakdown
      const expectedSystemTokens = ctx.tokenMeter.estimateMessage(createSystemMessage('system prompt'))
      const expectedMessageTokens = ctx.tokenMeter.estimateMessage(checkpointMsg) + ctx.tokenMeter.estimateMessage(tailUserMsg)

      expect(afterMeasure.nodes.map(node => node.seq)).toEqual([systemSeq, expect.any(Number), expect.any(Number)])
      expect(afterMeasure.surfaceTokens).toBe(expectedSystemTokens + expectedMessageTokens)
      expect(breakdown).toEqual({
        systemTokens: expectedSystemTokens,
        toolsTokens: 0,
        messageTokens: expectedMessageTokens,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('deducts inherited parent runtime-context snapshots in subagent forks while pricing subagent-owned snapshots', () => {
    const service = meter()
    const parent = Session.create(SessionId('runtime-context-parent'))
    const parentUserMsg = createUserMessage({
      content: [{ type: 'text', text: 'parent question' }],
      source: { kind: 'user' },
    })
    const parentUserSeq = parent.append('user/message', parentUserMsg, { surfaceOp: 'append' }).seq
    const inheritedRcMsg = createUserMessage({
      content: [{ type: 'text', text: 'parent runtime context that must not enter subagent request' }],
      source: { kind: 'runtime-context' },
    })
    const inheritedRcSeq = parent.append('user/message', inheritedRcMsg, { surfaceOp: 'append' }).seq

    const seed = parent.snapshotEvents()
    const inheritedEventCount = SessionLogOffset(seed.length)
    const subagent = Session.create(
      SessionId('runtime-context-subagent'),
      seed,
      {
        version: parent.header.version,
        id: SessionId('runtime-context-subagent'),
        createdAt: parent.header.createdAt,
        isSeeded: true,
        origin: 'subagent',
        delegationDepth: 1,
        parentSession: parent.id,
      },
      inheritedEventCount,
    )

    const ownRcMsg = createUserMessage({
      content: [{ type: 'text', text: 'subagent own runtime context snapshot' }],
      source: { kind: 'runtime-context' },
    })
    const ownRcSeq = subagent.append('user/message', ownRcMsg, { surfaceOp: 'append' }).seq

    const measured = service.measure(subagent)
    expectSurfaceTotal(measured)

    const parentUserTokens = service.estimateMessage(parentUserMsg)
    const ownRcTokens = service.estimateMessage(ownRcMsg)
    const bySeq = new Map(measured.nodes.map(node => [node.seq, node]))
    expect(bySeq.get(parentUserSeq)).toEqual({ seq: parentUserSeq, tokens: parentUserTokens, heuristicTokens: parentUserTokens })
    expect(bySeq.get(inheritedRcSeq)).toEqual({ seq: inheritedRcSeq, tokens: 0, heuristicTokens: 0 })
    expect(bySeq.get(ownRcSeq)).toEqual({ seq: ownRcSeq, tokens: ownRcTokens, heuristicTokens: ownRcTokens })
    expect(measured.surfaceTokens).toBe(parentUserTokens + ownRcTokens)
  })
})

describe('CJK-aware text token estimation', () => {
  it('keeps pure ASCII at ~4 chars per token and prices CJK/fullwidth at ~1 char per token', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('abcd')).toBe(1)
    expect(estimateTextTokens('abcde')).toBe(2)

    const chinese4000 = '中'.repeat(4000)
    expect(estimateTextTokens(chinese4000)).toBe(4000)

    // Kana, CJK punctuation, CJK compatibility ideographs, and fullwidth forms each count as 4 quarter-tokens.
    expect(estimateTextTokens('、あア')).toBe(3)
    expect(estimateTextTokens('，。！？（）')).toBe(6)
    expect(estimateTextTokens('\u3400\uF900\uFF01')).toBe(3)

    // Non-CJK non-ASCII characters (e.g. accented Latin / Cyrillic) count as 2 quarter-tokens (~2 chars/token).
    expect(estimateTextTokens('éé')).toBe(1)
    expect(estimateTextTokens('ééé')).toBe(2)

    // Mixed ASCII (4 chars -> 4 quarter-tokens = 1) + 4 CJK chars (16 quarter-tokens = 4) -> 5 tokens.
    expect(estimateTextTokens('test测试一下')).toBe(5)

    // Message estimation propagates CJK pricing through content and system-message paths.
    const service = meter()
    expect(service.estimateMessage(textMessage(chinese4000))).toBe(4000 + 4 + 4)
    expect(service.estimateMessage(createSystemMessage('中文系统提示'))).toBe(6 + 4)
    // Multi-block system messages accumulate quarter-tokens across blocks without extra rounding drift.
    expect(service.estimateMessage({
      ...createSystemMessage(''),
      content: [
        { type: 'text', text: 'ab' },
        { type: 'text', text: 'cd' },
        { type: 'text', text: '中文' },
      ],
    })).toBe(1 + 2 + 4)
  })
})

describe('TokenMeter.measure memoization and invalidation', () => {
  it('returns identical memoized measurement on unchanged reads and invalidates on requestHeader or llm topology changes', () => {
    const ctx = new Context()
    new SessionProjectionRegistry(ctx)
    const service = new TokenMeter(ctx)
    const session = Session.create(SessionId('memo-invalidation'))
    const headerA = header('model-a', { tools: [READ_TOOL] })
    const headerB = header('model-b', { tools: [READ_TOOL, { name: 'write', description: 'write', parameters: { type: 'object' } }] })

    appendHeader(session, headerA)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Measure repeated calls' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const first = service.measure(session)
    const second = service.measure(session)
    expect(second).toBe(first)

    const withOverride = service.measure(session, headerB)
    expect(withOverride).not.toBe(first)
    expect(withOverride.totalTokens).toBeGreaterThan(first.totalTokens)
    expect(service.measure(session, headerB)).toBe(withOverride)

    const backToSessionHeader = service.measure(session)
    expect(backToSessionHeader).not.toBe(withOverride)
    expect(service.measure(session)).toBe(backToSessionHeader)

    ctx.emit('llm/adapters-updated')
    const afterLlmUpdate = service.measure(session)
    expect(afterLlmUpdate).not.toBe(backToSessionHeader)
    expect(afterLlmUpdate).toEqual(backToSessionHeader)
    expect(service.measure(session)).toBe(afterLlmUpdate)
  })
})
