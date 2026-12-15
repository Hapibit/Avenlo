import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { selectCompactionInstruction, summarizeWithLlm } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'

class ConfigurableSummaryAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly modelInfo: Partial<Omit<LlmResolvedModelInfo, 'provider' | 'id' | 'name'>>) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...this.modelInfo,
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'compact summary' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeOwner(provider = 'mock', model = 'mock-model'): Agent {
  const session = Session.create(SessionId('summarizer-options-session'))
  return { session, options: { provider, model } } as Agent
}

describe('summarizeWithLlm model capability clamping and reasoning effort', () => {
  it('clamps config.maxTokens to model defaultMaxTokens and picks the lowest reasoning effort', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new ConfigurableSummaryAdapter({
      defaultMaxTokens: 32768,
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    try {
      const result = await summarizeWithLlm(
        ctx,
        { summarizationProvider: '', summarizationModel: '', maxTokens: 65536 },
        {
          messages: [createUserMessage({
            content: [{ type: 'text', text: 'earlier history' }],
            source: { kind: 'user' },
          })],
        },
        makeOwner(),
      )

      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]?.maxTokens).toBe(32768)
      expect(adapter.requests[0]?.reasoningEffort).toBe('off')
      expect(result.maxTokens).toBe(32768)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps smaller config.maxTokens and falls back to the first declared reasoning effort', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new ConfigurableSummaryAdapter({
      defaultMaxTokens: 32768,
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('medium'), name: 'Medium' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    try {
      const result = await summarizeWithLlm(
        ctx,
        { summarizationProvider: '', summarizationModel: '', maxTokens: 4096 },
        {
          messages: [createUserMessage({
            content: [{ type: 'text', text: 'earlier history' }],
            source: { kind: 'user' },
          })],
        },
        makeOwner(),
      )

      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]?.maxTokens).toBe(4096)
      expect(adapter.requests[0]?.reasoningEffort).toBe('medium')
      expect(result.maxTokens).toBe(4096)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back safely when resolveModelInfo throws or omits model limits and reasoning', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new ConfigurableSummaryAdapter({})
    ctx.llm.registerAdapter(['mock'], adapter)
    const originalResolve = ctx.llm.resolveModelInfo.bind(ctx.llm)
    ctx.llm.resolveModelInfo = () => Promise.reject(new Error('lookup unsupported'))
    try {
      const result = await summarizeWithLlm(
        ctx,
        { summarizationProvider: '', summarizationModel: '', maxTokens: 16384 },
        {
          messages: [createUserMessage({
            content: [{ type: 'text', text: 'earlier history' }],
            source: { kind: 'user' },
          })],
        },
        makeOwner(),
      )

      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]?.maxTokens).toBe(16384)
      expect(adapter.requests[0]?.reasoningEffort).toBeUndefined()
      expect(result.maxTokens).toBe(16384)
    } finally {
      ctx.llm.resolveModelInfo = originalResolve
      await ctx.fiber.dispose()
    }
  })

  it('rethrows when resolveModelInfo fails after the caller signal is already aborted', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new ConfigurableSummaryAdapter({})
    ctx.llm.registerAdapter(['mock'], adapter)
    const originalResolve = ctx.llm.resolveModelInfo.bind(ctx.llm)
    const controller = new AbortController()
    const abortReason = new Error('compaction aborted')
    ctx.llm.resolveModelInfo = () => {
      controller.abort(abortReason)
      return Promise.reject(abortReason)
    }
    try {
      await expect(summarizeWithLlm(
        ctx,
        { summarizationProvider: '', summarizationModel: '', maxTokens: 16384 },
        {
          messages: [createUserMessage({
            content: [{ type: 'text', text: 'earlier history' }],
            source: { kind: 'user' },
          })],
        },
        makeOwner(),
        controller.signal,
      )).rejects.toThrow('compaction aborted')
      expect(adapter.requests).toHaveLength(0)
    } finally {
      ctx.llm.resolveModelInfo = originalResolve
      await ctx.fiber.dispose()
    }
  })

  it('appends user focusInstruction to both engineering and companion compaction prompts', async () => {
    const engMessages = [createUserMessage({
      content: [{ type: 'text', text: 'Fix packages/core/tools/src/index.ts type error.' }],
      source: { kind: 'user' },
    })]
    const engInstruction = selectCompactionInstruction(engMessages, 'deep', 'preserve public exports and failing test command')
    expect(engInstruction).toContain('USER COMPACTION FOCUS (HIGHEST PRIORITY)')
    expect(engInstruction).toContain('preserve public exports and failing test command')

    const companionMessages = [createUserMessage({
      content: [{ type: 'text', text: '今天复习高数和线性代数有点累，陪我聊聊学习计划和明天的约定，记住我喜欢番茄钟学习法。' }],
      source: { kind: 'user' },
    })]
    const companionInstruction = selectCompactionInstruction(companionMessages, 'deep', '保留番茄钟约定与明天复习安排')
    expect(companionInstruction).toContain('用户指定的最高优先级保留焦点')
    expect(companionInstruction).toContain('保留番茄钟约定与明天复习安排')

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new ConfigurableSummaryAdapter({ defaultMaxTokens: 8192 })
    ctx.llm.registerAdapter(['mock'], adapter)
    try {
      await summarizeWithLlm(
        ctx,
        { summarizationProvider: '', summarizationModel: '', maxTokens: 8192 },
        { messages: engMessages, focusInstruction: 'keep interface contract' },
        makeOwner(),
      )
      const promptMsg = adapter.requests[0]?.messages.at(-1)
      const promptText = promptMsg?.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n')
      expect(promptText).toContain('keep interface contract')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
