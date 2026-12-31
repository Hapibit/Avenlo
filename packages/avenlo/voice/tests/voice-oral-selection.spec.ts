import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallControls } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, type Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { runVoiceOralSelectionCall } from '../src/voice-oral-selection.js'

interface MockAuxiliarySelectOptions {
  readonly allowPrimaryFallback?: boolean
}

interface MockAuxiliarySelection {
  readonly route: { readonly provider: string; readonly model: string }
  readonly configure: (controls: LlmCallControls) => LlmCallControls
}

function createFakeAgent(ctx: Context, provider = 'primary-provider', model = 'primary-model'): Agent {
  const sessionId = SessionId('voice-oral-selection-test')
  const sessionPartial: Pick<Session, 'id' | 'header'> = {
    id: sessionId,
    header: buildSessionHeader(sessionId, { agentPreset: 'chat' }),
  }
  const agentPartial: Partial<Agent> = {
    id: sessionId,
    ctx,
    session: sessionPartial as Session,
    options: { provider, model },
  }
  return agentPartial as Agent
}

function installMockAuxiliaryModel(
  ctx: Context,
  select: (
    descriptor: unknown,
    warn: unknown,
    primary: unknown,
    signal: AbortSignal | undefined,
    options: MockAuxiliarySelectOptions | undefined,
  ) => Promise<MockAuxiliarySelection>,
): void {
  const tasks = new Map<string, object[]>()
  ctx.reflect.provide('auxiliaryModel', {
    tasks,
    preferences: new Map<string, () => object>(),
    checkDeclaration: () => {},
    register: (descriptor: { readonly id: string }) => {
      const list = tasks.get(descriptor.id) ?? []
      list.push(descriptor)
      tasks.set(descriptor.id, list)
      return () => {
        const current = tasks.get(descriptor.id)
        if (current !== undefined) tasks.set(descriptor.id, current.filter(item => item !== descriptor))
      }
    },
    select,
  })
}

function installSpyLlm(ctx: Context) {
  const calledRoutes: Array<{ readonly provider: string; readonly model: string }> = []
  const prepareCall = vi.fn(async (cfg: { readonly provider: string; readonly model: string }) => {
    calledRoutes.push({ provider: cfg.provider, model: cfg.model })
    return {
      config: cfg,
      async *stream() {
        yield { type: 'text-delta', text: 'picked excerpt' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  })
  const stream = vi.fn(async function * (cfg: { readonly provider: string; readonly model: string }) {
    calledRoutes.push({ provider: cfg.provider, model: cfg.model })
    yield { type: 'text-delta', text: 'picked excerpt' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  ctx.reflect.provide('llm', { prepareCall, stream })
  return { calledRoutes, prepareCall, stream }
}

describe('runVoiceOralSelectionCall P4 auxiliary-only routing', () => {
  it('returns unavailable and never calls primaryRoute when auxiliaryModel service is absent', async () => {
    const ctx = new Context()
    try {
      const llmSpy = installSpyLlm(ctx)
      const debugSpy = vi.spyOn(ctx.logger, 'debug')
      const agent = createFakeAgent(ctx)
      const result = await runVoiceOralSelectionCall({
        hostCtx: ctx,
        agent,
        prompt: 'Pick one sentence',
        maxOutputTokens: 128,
        signal: new AbortController().signal,
      })
      expect(result).toEqual({ kind: 'unavailable' })
      expect(llmSpy.prepareCall).not.toHaveBeenCalled()
      expect(llmSpy.stream).not.toHaveBeenCalled()
      expect(llmSpy.calledRoutes).toEqual([])
      expect(debugSpy).toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([
    ['AUXILIARY_MODEL_UNAVAILABLE', Object.assign(new Error('aux unavailable'), { code: 'AUXILIARY_MODEL_UNAVAILABLE' })],
    ['budget exhausted', new Error('daily budget exhausted')],
    ['timeout', new Error('auxiliary model timed out')],
  ])('returns unavailable and never falls back to primaryRoute on %s', async (_label, thrown) => {
    const ctx = new Context()
    try {
      const llmSpy = installSpyLlm(ctx)
      const debugSpy = vi.spyOn(ctx.logger, 'debug')
      const select = vi.fn<(...args: unknown[]) => Promise<never>>(async () => { throw thrown })
      installMockAuxiliaryModel(ctx, select)
      const agent = createFakeAgent(ctx)
      const result = await runVoiceOralSelectionCall({
        hostCtx: ctx,
        agent,
        prompt: 'Pick one sentence',
        maxOutputTokens: 128,
        signal: new AbortController().signal,
      })
      expect(result).toEqual({ kind: 'unavailable' })
      expect(select).toHaveBeenCalledTimes(1)
      expect(select.mock.calls[0]?.[4]).toEqual({ allowPrimaryFallback: false })
      expect(llmSpy.prepareCall).not.toHaveBeenCalled()
      expect(llmSpy.stream).not.toHaveBeenCalled()
      expect(debugSpy).toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses only the resolved auxiliary route when auxiliaryModel succeeds', async () => {
    const ctx = new Context()
    try {
      const llmSpy = installSpyLlm(ctx)
      const select = vi.fn(async (
        _descriptor: unknown,
        _warn: unknown,
        _primary: unknown,
        _signal: AbortSignal | undefined,
        options: MockAuxiliarySelectOptions | undefined,
      ) => {
        expect(options).toEqual({ allowPrimaryFallback: false })
        return {
          route: { provider: 'aux-provider', model: 'aux-mini' },
          configure: (controls: LlmCallControls) => controls,
        }
      })
      installMockAuxiliaryModel(ctx, select)
      const agent = createFakeAgent(ctx, 'expensive-primary', 'heavy-model')
      const result = await runVoiceOralSelectionCall({
        hostCtx: ctx,
        agent,
        prompt: 'Pick one sentence',
        maxOutputTokens: 128,
        signal: new AbortController().signal,
      })
      expect(result).toEqual({ kind: 'text', text: 'picked excerpt' })
      expect(llmSpy.calledRoutes).toEqual([{ provider: 'aux-provider', model: 'aux-mini' }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('returns unavailable without calling llm when hostCtx and agent.ctx cannot bind an auxiliary slot', async () => {
    const ctx = new Context()
    try {
      const llmSpy = installSpyLlm(ctx)
      const debugSpy = vi.spyOn(ctx.logger, 'debug')
      const slotlessCtx: Partial<Context> = {
        get: ctx.get.bind(ctx),
        logger: ctx.logger,
      }
      const agent = createFakeAgent(slotlessCtx as Context)
      const result = await runVoiceOralSelectionCall({
        hostCtx: slotlessCtx as Context,
        agent,
        prompt: 'Pick one sentence',
        maxOutputTokens: 128,
        signal: new AbortController().signal,
      })
      expect(result).toEqual({ kind: 'unavailable' })
      expect(llmSpy.prepareCall).not.toHaveBeenCalled()
      expect(llmSpy.stream).not.toHaveBeenCalled()
      expect(debugSpy).toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
