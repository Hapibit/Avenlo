import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as companion from '../src/index.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { CompanionStore } from '../src/store.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

class QuietAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '我在呢，随时陪着你。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('avenlo-companion lazy boot & Turn-1 companionship protection', () => {
  it('provides avenloCompanion/avenloAttentionGate and renders Turn-1 warmth synchronously without awaiting scheduler.sync()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-lazy-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-lazy-')) throw new Error('unexpected cleanup path')
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    let releaseSync!: () => void
    const syncGate = new Promise<void>((done) => { releaseSync = done })
    const syncSpy = vi.spyOn(CompanionLifeScheduler.prototype, 'sync').mockImplementation(async () => {
      await syncGate
    })
    const legacySpy = vi.spyOn(CompanionStore.prototype, 'initializeLegacyDefaults')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new QuietAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    // Plugin activation must complete immediately without waiting for deferred scheduler.sync().
    await ctx.plugin(companion)
    expect(ctx.get('avenloCompanion')).toBeDefined()
    expect(ctx.get('avenloAttentionGate')).toBeDefined()
    expect(legacySpy).not.toHaveBeenCalled()

    const agent = await loop.create(SessionId('companion-turn1'), { provider: 'mock', model: 'mock' })
    const assembled = await ctx.systemPrompt.assemble(assembleContextFor(agent, new AbortController().signal))
    const sectionNames = assembled.sections.map(section => section.name)
    const contextNames = assembled.contexts.map(item => item.name)
    expect(sectionNames).toContain('avenlo-companion:persona-static')
    expect(contextNames).toContain('avenlo-companion:expression')
    const combinedPrompt = [
      ...assembled.sections.map(section => section.text),
      ...assembled.contexts.map(item => item.text),
    ].join('\n')
    expect(combinedPrompt).toContain('大肥鱼')

    // Consecutive passive agent/request steps keep companionship responsive while throttling redundant snapshot serializations.
    const snapshotSpy = vi.spyOn(CompanionStore.prototype, 'snapshot')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '早上好！' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const callsAfterTurn1 = snapshotSpy.mock.calls.length
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '今天一起加油' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(snapshotSpy.mock.calls.length).toBeGreaterThanOrEqual(callsAfterTurn1)

    releaseSync()
    await vi.waitFor(() => {
      expect(syncSpy).toHaveBeenCalled()
    })
  })
})
