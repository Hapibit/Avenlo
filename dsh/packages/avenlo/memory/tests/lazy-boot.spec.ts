import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import * as llmIndexModule from '../src/llm-index.ts'
import { MemoryStore } from '../src/store.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

class CaptureAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '记得啦，我会一直按你的习惯来。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('avenlo-memory lazy warmup & Turn-1 lexical preference recall', () => {
  it('provides memory services synchronously, keeps Turn-1 lexical preference recall active, and defers vector/model-index warmup off boot()', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-mem-lazy-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', home)

    const warmVectorsSpy = vi.spyOn(MemoryStore.prototype, 'warmVectorsAsync')
    const enrichSpy = vi.spyOn(llmIndexModule, 'enrichMemoryCardsWithModel')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)

    expect(ctx.get('avenloMemoryRead')).toBeDefined()
    expect(ctx.get('avenloMemoryContext')).toBeDefined()
    expect(ctx.get('avenloMemoryDigest')).toBeDefined()
    expect(ctx.get('avenloMemoryConsolidate')).toBeDefined()
    expect(warmVectorsSpy).not.toHaveBeenCalled()
    expect(enrichSpy).not.toHaveBeenCalled()

    const adapter = new CaptureAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('mem-turn1-warmth'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal
    await ui.remember(agent, '用户喜欢被叫作小陈，交流时偏好温暖简洁的语气', 'user_fact', 'global', undefined, sig)

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我叫什么，平时交流偏好什么语气？' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    const reqText = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    expect(reqText).toContain('小陈')
  })
})
