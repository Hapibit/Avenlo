/**
 * Proactive aged-image offloading with hysteresis: pre-step offloading caps
 * retained vision inputs in single batches (`maxRetainedImages` -> `offloadTargetImages`)
 * while protecting recent user turns and recent observation steps, stays idempotent,
 * validates configuration strictly, and preserves reactive recovery.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createUnpublishedSession,
  MemorySessionDataService,
  mountAgentLoopTestDependencies,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  projectOffloadedImages,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as offload from '../src/index.ts'
import type { ImageOffloadConfig } from '../src/index.ts'
import {
  DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS,
  DEFAULT_PROTECT_RECENT_USER_TURNS,
  offloadAgedImages,
  resolveImageOffloadConfig,
} from '../src/image-offload.ts'
import { imageOffloadProjection } from '../src/projection.ts'

type ScriptEntry = StreamChunk[] | (() => never)
type OffloadTestMessageSource = Parameters<typeof createUserMessage>[0]['source']

function makeOffloadSource(kind: string): OffloadTestMessageSource {
  return { kind } as OffloadTestMessageSource
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(readonly script: ScriptEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('script exhausted')
    if (typeof entry === 'function') entry()
    else yield * entry
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function offloadRequired(offloadImages: number): () => never {
  return () => {
    throw new LlmError('request images exceed the route budget', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages })
  }
}

function image(name: string, hashChar = 'a'): ImageBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${hashChar.repeat(64)}` as never,
      name,
      mediaType: 'image/png',
      bytes: 128,
      width: 1280,
      height: 720,
    },
  }
}

function liveImageNames(options: GenerateOptions): string[] {
  const names: string[] = []
  for (const message of options.messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) names.push(block.attachment.name ?? '')
    }
  }
  return names
}

function offloadedImageNames(options: GenerateOptions): string[] {
  const names: string[] = []
  for (const message of options.messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded === true) names.push(block.attachment.name ?? '')
    }
  }
  return names
}

function sessionImageStates(session: Session): Array<{ readonly name: string; readonly offloaded: boolean }> {
  const result: Array<{ readonly name: string; readonly offloaded: boolean }> = []
  for (const message of session.deriveMessages()) {
    for (const block of message.content) {
      if (block.type === 'image') {
        result.push({ name: block.attachment.name ?? '', offloaded: block.offloaded === true })
      }
    }
  }
  return result
}

function offloadDecisions(session: Session) {
  return session.snapshotEvents().filter(event => event.type === 'image/offload')
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function createProjectionSession(id: string, seed?: ReturnType<Session['snapshotEvents']>): Promise<Session> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, {
    id: brandString<SessionId>(id),
    ...(seed === undefined ? {} : { seed }),
    projections: [imageOffloadProjection],
  })
}

function appendUserImageTurn(
  session: Session,
  turn: number,
  names: readonly string[],
  options: {
    readonly sourceKind?: 'user' | 'avenlo-pet' | 'avenlo-voice'
    readonly toolImageNames?: readonly string[]
  } = {},
): void {
  const sourceKind = options.sourceKind ?? 'user'
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `turn ${String(turn)}` }, ...names.map(name => image(name))],
    source: makeOffloadSource(sourceKind),
  }), { surfaceOp: 'append' })

  if (options.toolImageNames !== undefined && options.toolImageNames.length > 0) {
    const callId = brandString<ToolCallId>(`screen-${String(turn)}`)
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', {
      turn,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step: 1, callId, name: 'avenlo_observe_screen', arguments: '{}' })
    session.append('tool/result', {
      turn,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: options.toolImageNames.map(name => image(name)),
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
  }

  session.append('assistant/message', {
    turn,
    step: 2,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: `reply ${String(turn)}` }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function createHarness(adapter: ScriptedAdapter, config?: ImageOffloadConfig): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  if (config === undefined) {
    await ctx.plugin(offload)
  } else {
    await ctx.plugin(offload, config)
  }
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

describe('ImageOffloadConfig validation', () => {
  it('defaults protectRecentUserTurns and protectRecentObservationSteps to 2 and disables proactive mode when maxRetainedImages is omitted', () => {
    expect(DEFAULT_PROTECT_RECENT_USER_TURNS).toBe(2)
    expect(DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS).toBe(2)
    expect(resolveImageOffloadConfig(undefined)).toBeUndefined()
    expect(resolveImageOffloadConfig({})).toBeUndefined()
    expect(resolveImageOffloadConfig({ protectRecentUserTurns: 3 })).toBeUndefined()
    expect(resolveImageOffloadConfig({ protectRecentObservationSteps: 1 })).toBeUndefined()
    expect(resolveImageOffloadConfig({ maxRetainedImages: 6 })).toEqual({
      maxRetainedImages: 6,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    expect(resolveImageOffloadConfig({
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })).toEqual({
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    expect(resolveImageOffloadConfig({
      maxRetainedImages: 0,
      protectRecentUserTurns: 0,
      protectRecentObservationSteps: 0,
    })).toEqual({
      maxRetainedImages: 0,
      protectRecentUserTurns: 0,
      protectRecentObservationSteps: 0,
    })
    expect(offload.Config['~standard'].validate(undefined)).toEqual({ value: {} })
    expect(offload.Config['~standard'].validate({ maxRetainedImages: 6 })).toEqual({
      value: {
        maxRetainedImages: 6,
        protectRecentUserTurns: 2,
        protectRecentObservationSteps: 2,
      },
    })
  })

  it('rejects negative, non-integer, non-finite, non-object, and unknown config values through Standard Schema, Cordis, and helpers', async () => {
    const invalidConfigs: unknown[] = [
      null,
      'invalid',
      [6],
      { maxRetainedImages: -1 },
      { maxRetainedImages: 1.5 },
      { maxRetainedImages: Number.NaN },
      { maxRetainedImages: Number.POSITIVE_INFINITY },
      { maxRetainedImages: 6, protectRecentUserTurns: -1 },
      { maxRetainedImages: 6, protectRecentUserTurns: 0.5 },
      { protectRecentUserTurns: -2 },
      { maxRetainedImages: 6, protectRecentObservationSteps: -1 },
      { maxRetainedImages: 6, protectRecentObservationSteps: 0.5 },
      { protectRecentObservationSteps: -2 },
      { maxRetainedImages: 6, offloadTargetImages: -1 },
      { maxRetainedImages: 6, offloadTargetImages: 2.5 },
      { offloadTargetImages: -2 },
      { maxImages: 6 },
    ]

    for (const bad of invalidConfigs) {
      const result = offload.Config['~standard'].validate(bad)
      expect('issues' in result).toBe(true)

      const ctx = new Context()
      contexts.push(ctx)
      await mountAgentLoopTestDependencies(ctx)
      await expect(ctx.plugin(offload, bad as ImageOffloadConfig)).rejects.toThrow()
    }

    expect(() => resolveImageOffloadConfig({ maxImages: 6 } as ImageOffloadConfig)).toThrow(/unknown key "maxImages"/)

    const session = await createProjectionSession('invalid-options')
    expect(() => offloadAgedImages(session, { maxRetainedImages: -1 })).toThrow(/maxRetainedImages .* non-negative integer/)
    expect(() => offloadAgedImages(session, { maxRetainedImages: 2.5 })).toThrow(/maxRetainedImages .* non-negative integer/)
    expect(() => offloadAgedImages(session, { maxRetainedImages: 2, protectRecentUserTurns: -1 })).toThrow(
      /protectRecentUserTurns .* non-negative integer/,
    )
    expect(() => offloadAgedImages(session, { maxRetainedImages: 2, protectRecentObservationSteps: -1 })).toThrow(
      /protectRecentObservationSteps .* non-negative integer/,
    )
    expect(() => offloadAgedImages(session, { maxRetainedImages: 6, offloadTargetImages: -1 })).toThrow(
      /offloadTargetImages .* non-negative integer/,
    )
  })
})

describe('offloadAgedImages pure helper', () => {
  it('returns 0 with zero log appends when live images are within maxRetainedImages (<= 6)', async () => {
    const session = await createProjectionSession('within-budget')
    appendUserImageTurn(session, 1, ['t1-a', 't1-b'])
    appendUserImageTurn(session, 2, ['t2-a', 't2-b'])
    appendUserImageTurn(session, 3, ['t3-a', 't3-b'])
    const beforeCount = session.snapshotEvents().length

    expect(offloadAgedImages(session, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })).toBe(0)
    expect(session.snapshotEvents()).toHaveLength(beforeCount)
    expect(offloadDecisions(session)).toHaveLength(0)
  })

  it('offloads oldest user and tool-result images outside protectRecentUserTurns while preserving recent turns and replay parity', async () => {
    const session = await createProjectionSession('aged-user-and-tool')
    appendUserImageTurn(session, 1, ['t1-user'], { toolImageNames: ['t1-shot-1', 't1-shot-2'] })
    appendUserImageTurn(session, 2, ['t2-pet'], { sourceKind: 'avenlo-pet', toolImageNames: ['t2-shot'] })
    appendUserImageTurn(session, 3, ['t3-voice'], { sourceKind: 'avenlo-voice', toolImageNames: ['t3-shot'] })
    appendUserImageTurn(session, 4, ['t4-user'], { toolImageNames: ['t4-shot'] })

    // Transient injected user/message nodes MUST NOT advance the recent-user-turn window.
    for (const kind of ['runtime-context', 'avenlo-memory', 'skill-invocation', 'job-completion'] as const) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<${kind}>transient</${kind}>` }],
        source: makeOffloadSource(kind),
      }), { surfaceOp: 'append' })
    }

    // 9 live images total; maxRetainedImages = 6, offloadTargetImages = 2, protectRecentUserTurns = 2.
    // Turns 3 and 4 are protected (4 images), so all 5 eligible images across Turns 1 & 2 offload in ONE event.
    const count = offloadAgedImages(session, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    expect(count).toBe(5)
    expect(offloadDecisions(session)).toHaveLength(1)
    expect(sessionImageStates(session)).toEqual([
      { name: 't1-user', offloaded: true },
      { name: 't1-shot-1', offloaded: true },
      { name: 't1-shot-2', offloaded: true },
      { name: 't2-pet', offloaded: true },
      { name: 't2-shot', offloaded: true },
      { name: 't3-voice', offloaded: false },
      { name: 't3-shot', offloaded: false },
      { name: 't4-user', offloaded: false },
      { name: 't4-shot', offloaded: false },
    ])

    const projected = projectOffloadedImages(session.deriveMessages(), ref => offloadedImageText(ref))
    const projectedTexts = projected.flatMap(msg => msg.content.filter(b => b.type === 'text').map(b => b.text))
    for (const name of ['t1-user', 't1-shot-1', 't1-shot-2', 't2-pet', 't2-shot']) {
      expect(projectedTexts.some(text => text.includes(name))).toBe(true)
    }
    expect(projected.flatMap(msg => msg.content.filter(b => b.type === 'image'))).toHaveLength(4)

    const replayed = await createProjectionSession('aged-user-and-tool-replay', session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('caps offloading to eligible aged images and stays strictly idempotent when protected turns alone exceed maxRetainedImages', async () => {
    const session = await createProjectionSession('protected-exceeds-cap')
    appendUserImageTurn(session, 1, ['old-1'])
    appendUserImageTurn(session, 2, ['recent-2a', 'recent-2b', 'recent-2c'])
    appendUserImageTurn(session, 3, ['recent-3a', 'recent-3b', 'recent-3c'])

    expect(offloadAgedImages(session, { maxRetainedImages: 2, protectRecentUserTurns: 2 })).toBe(1)
    expect(offloadDecisions(session)).toHaveLength(1)
    const eventsAfterFirst = session.snapshotEvents().length
    const genAfterFirst = session.surface.contentGeneration

    expect(offloadAgedImages(session, { maxRetainedImages: 2, protectRecentUserTurns: 2 })).toBe(0)
    expect(session.snapshotEvents()).toHaveLength(eventsAfterFirst)
    expect(session.surface.contentGeneration).toBe(genAfterFirst)
    expect(offloadDecisions(session)).toHaveLength(1)
  })

  it('supports fallback turn boundaries without user messages, protectRecentUserTurns: 0, and ignores assistant images', async () => {
    const synthetic = await createProjectionSession('synthetic-turns')
    for (let turn = 1; turn <= 3; turn += 1) {
      const callId = brandString<ToolCallId>(`syn-${String(turn)}`)
      synthetic.append('turn/start', { turn })
      synthetic.append('assistant/message', {
        turn,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [
            image(`assistant-ignored-${String(turn)}`),
            { type: 'tool-call', id: callId, name: 'observe', arguments: '{}' },
          ],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      synthetic.append('tool/call', { turn, step: 1, callId, name: 'observe', arguments: '{}' })
      synthetic.append('tool/result', {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId,
          content: [image(`tool-turn-${String(turn)}`)],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      synthetic.append('turn/end', { turn, reason: { kind: 'completed' } })
    }

    expect(offloadAgedImages(synthetic, { maxRetainedImages: 1 })).toBe(1)
    expect(offloadDecisions(synthetic)).toHaveLength(1)
    expect(sessionImageStates(synthetic)).toEqual([
      { name: 'assistant-ignored-1', offloaded: false },
      { name: 'tool-turn-1', offloaded: true },
      { name: 'assistant-ignored-2', offloaded: false },
      { name: 'tool-turn-2', offloaded: false },
      { name: 'assistant-ignored-3', offloaded: false },
      { name: 'tool-turn-3', offloaded: false },
    ])

    expect(offloadAgedImages(synthetic, { maxRetainedImages: 1, protectRecentUserTurns: 0 })).toBe(1)
    expect(sessionImageStates(synthetic)).toEqual([
      { name: 'assistant-ignored-1', offloaded: false },
      { name: 'tool-turn-1', offloaded: true },
      { name: 'assistant-ignored-2', offloaded: false },
      { name: 'tool-turn-2', offloaded: true },
      { name: 'assistant-ignored-3', offloaded: false },
      { name: 'tool-turn-3', offloaded: false },
    ])
  })

  it('offloads older screenshot steps inside a single user turn while protecting the user image and latest 2 observation steps', async () => {
    const session = await createProjectionSession('single-turn-20-gui-steps')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Complete 20 desktop steps' }, image('user-ref-img')],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    for (let step = 1; step <= 20; step += 1) {
      const callId = brandString<ToolCallId>(`gui-step-${String(step)}`)
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step, callId, name: 'avenlo_observe_screen', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          content: [image(`step-shot-${String(step)}`)],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }

    const offloaded = offloadAgedImages(session, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    expect(offloaded).toBe(18)
    expect(offloadDecisions(session)).toHaveLength(1)

    const states = sessionImageStates(session)
    expect(states[0]).toEqual({ name: 'user-ref-img', offloaded: false })
    for (let step = 1; step <= 18; step += 1) {
      expect(states[step]).toEqual({ name: `step-shot-${String(step)}`, offloaded: true })
    }
    expect(states[19]).toEqual({ name: 'step-shot-19', offloaded: false })
    expect(states[20]).toEqual({ name: 'step-shot-20', offloaded: false })

    expect(offloadAgedImages(session, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })).toBe(0)
  })

  it('batch-evicts from high watermark 6 down to low watermark 2 in one event with zero KV-cache thrash on subsequent steps', async () => {
    const session = await createProjectionSession('hysteresis-6-to-2')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Run 10 desktop observation steps' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const appendGuiStep = (step: number): void => {
      const callId = brandString<ToolCallId>(`lw-step-${String(step)}`)
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step, callId, name: 'avenlo_observe_screen', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          content: [image(`lw-${String(step)}`)],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }

    const policy = {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    } as const

    for (let step = 1; step <= 6; step += 1) {
      appendGuiStep(step)
      expect(offloadAgedImages(session, policy)).toBe(0)
    }
    expect(offloadDecisions(session)).toHaveLength(0)

    // Step 7 pushes live images to 7 > 6 => one batch event offloads steps 1..5 down to 2 live images.
    appendGuiStep(7)
    expect(offloadAgedImages(session, policy)).toBe(5)
    expect(offloadDecisions(session)).toHaveLength(1)
    expect(sessionImageStates(session).filter(s => !s.offloaded).map(s => s.name)).toEqual(['lw-6', 'lw-7'])

    // Steps 8..10 keep live images <= 6 (3, 4, 5) => zero image/offload events emitted.
    for (let step = 8; step <= 10; step += 1) {
      appendGuiStep(step)
      expect(offloadAgedImages(session, policy)).toBe(0)
    }
    expect(offloadDecisions(session)).toHaveLength(1)
    expect(sessionImageStates(session).filter(s => !s.offloaded).map(s => s.name)).toEqual([
      'lw-6',
      'lw-7',
      'lw-8',
      'lw-9',
      'lw-10',
    ])
  })
})

describe('proactive agent/pre-step integration', () => {
  it('does zero proactive offloading when maxRetainedImages is omitted', async () => {
    const adapter = new ScriptedAdapter([
      textResponse('r1'),
      textResponse('r2'),
      textResponse('r3'),
      textResponse('r4'),
    ])
    const ctx = await createHarness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('reactive-only-default'), { provider: 'mock', model: 'mock' })

    for (let turn = 1; turn <= 4; turn += 1) {
      agent.followup(createUserMessage({
        content: [image(`img-${String(turn)}a`), image(`img-${String(turn)}b`)],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()
    }

    expect(adapter.requests).toHaveLength(4)
    expect(offloadDecisions(agent.session)).toEqual([])
    expect(offloadedImageNames(adapter.requests[3]!)).toEqual([])
    expect(liveImageNames(adapter.requests[3]!)).toEqual([
      'img-1a', 'img-1b', 'img-2a', 'img-2b', 'img-3a', 'img-3b', 'img-4a', 'img-4b',
    ])
  })

  it('proactively offloads aged images on agent/pre-step while protecting recent user turns and staying idempotent', async () => {
    const adapter = new ScriptedAdapter([
      textResponse('r1'),
      textResponse('r2'),
      textResponse('r3'),
      textResponse('r4'),
      textResponse('r5'),
    ])
    const ctx = await createHarness(adapter, { maxRetainedImages: 4, offloadTargetImages: 2, protectRecentUserTurns: 2 })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('proactive-pre-step'), { provider: 'mock', model: 'mock' })

    for (let turn = 1; turn <= 4; turn += 1) {
      agent.followup(createUserMessage({
        content: [image(`t${String(turn)}-a`), image(`t${String(turn)}-b`)],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()
    }

    expect(offloadedImageNames(adapter.requests[0]!)).toEqual([])
    expect(offloadedImageNames(adapter.requests[1]!)).toEqual([])
    expect(offloadedImageNames(adapter.requests[2]!)).toEqual([])
    expect(offloadedImageNames(adapter.requests[3]!)).toEqual(['t1-a', 't1-b'])
    expect(liveImageNames(adapter.requests[3]!)).toEqual(['t2-a', 't2-b', 't3-a', 't3-b', 't4-a', 't4-b'])

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'follow up without images' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(offloadedImageNames(adapter.requests[4]!)).toEqual(['t1-a', 't1-b', 't2-a', 't2-b'])
    expect(liveImageNames(adapter.requests[4]!)).toEqual(['t3-a', 't3-b', 't4-a', 't4-b'])
    expect(offloadDecisions(agent.session)).toHaveLength(2)

    const eventsBefore = agent.session.snapshotEvents().length
    const decision = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 5,
        step: 2,
        signal: new AbortController().signal,
        modelSelection: { provider: 'mock', model: 'mock' },
      },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(agent.session.snapshotEvents()).toHaveLength(eventsBefore)
    expect(offloadDecisions(agent.session)).toHaveLength(2)
  })

  it('skips proactive pre-step offloading when the step signal is already aborted', async () => {
    const adapter = new ScriptedAdapter([])
    const ctx = await createHarness(adapter, { maxRetainedImages: 1, protectRecentUserTurns: 1 })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('proactive-aborted'), { provider: 'mock', model: 'mock' })
    appendUserImageTurn(agent.session, 1, ['old-1'])
    appendUserImageTurn(agent.session, 2, ['new-2'])

    const controller = new AbortController()
    controller.abort(new Error('cancelled before pre-step'))
    const decision = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 3,
        step: 1,
        signal: controller.signal,
        modelSelection: { provider: 'mock', model: 'mock' },
      },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(offloadDecisions(agent.session)).toEqual([])
  })

  it('preserves reactive IMAGE_OFFLOAD_REQUIRED recovery even for images inside the protected recent-turn window', async () => {
    const adapter = new ScriptedAdapter([
      textResponse('r1'),
      offloadRequired(2),
      textResponse('recovered'),
    ])
    const ctx = await createHarness(adapter, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('reactive-still-works'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [image('recent-1a'), image('recent-1b')],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    agent.followup(createUserMessage({
      content: [image('recent-2a'), image('recent-2b')],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    expect(offloadedImageNames(adapter.requests[1]!)).toEqual([])
    expect(offloadedImageNames(adapter.requests[2]!)).toEqual(['recent-1a', 'recent-1b'])
    expect(liveImageNames(adapter.requests[2]!)).toEqual(['recent-2a', 'recent-2b'])
    expect(offloadDecisions(agent.session)).toHaveLength(1)
  })

  it('skips deriveEventMessage on text-only events while respecting prior image/offload projections on raw image blocks', async () => {
    const adapter = new ScriptedAdapter([textResponse('ok')])
    const ctx = await createHarness(adapter, { maxRetainedImages: 1, protectRecentUserTurns: 1 })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('text-only-skip'), { provider: 'mock', model: 'mock' })
    const session = agent.session

    appendUserImageTurn(session, 1, ['old-img'])
    for (let turn = 2; turn <= 12; turn += 1) {
      session.append('turn/start', { turn })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `plain text turn ${String(turn)}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('step/start', { turn, step: 1 })
      session.append('assistant/message', {
        turn,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: `reply ${String(turn)}` }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    appendUserImageTurn(session, 13, ['latest-img'])

    const deriveSpy = vi.spyOn(session, 'deriveEventMessage')
    try {
      const first = offloadAgedImages(session, { maxRetainedImages: 1, protectRecentUserTurns: 1 })
      expect(first).toBe(1)
      expect(deriveSpy).toHaveBeenCalledTimes(3)

      deriveSpy.mockClear()
      const second = offloadAgedImages(session, { maxRetainedImages: 1, protectRecentUserTurns: 1 })
      expect(second).toBe(0)
      expect(deriveSpy).toHaveBeenCalledTimes(2)
    } finally {
      deriveSpy.mockRestore()
    }
  })

  it('triggers agent/pre-step intra-turn observation offload end-to-end inside AgentLoop while keeping the 2 most recent observation steps live', async () => {
    const adapter = new ScriptedAdapter([
      textResponse('final summary'),
    ])
    const ctx = await createHarness(adapter, {
      maxRetainedImages: 6,
      offloadTargetImages: 2,
      protectRecentUserTurns: 2,
      protectRecentObservationSteps: 2,
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('e2e-intra-turn-obs-offload'), { provider: 'mock', model: 'mock' })
    const session = agent.session

    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Observe desktop and summarize' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    for (let step = 1; step <= 7; step += 1) {
      const callId = brandString<ToolCallId>(`call-obs-${String(step)}`)
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: '{}' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          content: [image(`obs-step-${String(step)}`)],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }

    // 7 live observation screenshots > 6 => agent/pre-step batch-offloads obs-step-1..5 in 1 event,
    // keeping obs-step-6 and obs-step-7 live.
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Continue summary' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(offloadedImageNames(adapter.requests[0]!)).toEqual([
      'obs-step-1',
      'obs-step-2',
      'obs-step-3',
      'obs-step-4',
      'obs-step-5',
    ])
    expect(liveImageNames(adapter.requests[0]!)).toEqual(['obs-step-6', 'obs-step-7'])
    expect(offloadDecisions(session)).toHaveLength(1)
  })
})
