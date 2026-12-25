import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { registerKnowledgeTools } from '../src/tools.ts'

class NoopAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Carbon-Fix Worker A knowledge ragflow alias parity', () => {
  it('wraps isConcurrencySafe and execute with ragflow camelCase->snake_case alias normalization', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('kb-alias-parity-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    const dispose = registerKnowledgeTools(agent, {} as never, lifetime.signal, true)
    try {
      const readTool = agent.ctx.tools.get('avenlo_kb_read', agent)!
      expect(readTool.isConcurrencySafe?.({ path: 'doc.pdf', documentId: 'd1', chunkId: 'c1' })).toBe(true)
      expect(() => readTool.isConcurrencySafe?.({ path: 'doc.pdf', documentId: 'd1', document_id: 'd2', chunkId: 'c1' }))
        .toThrow('冲突')
    } finally {
      dispose()
      await ctx.fiber.dispose()
    }
  })
})
