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

describe('knowledge vs long-term memory boundary deduplication guidance', () => {
  it('instructs models on avenlo_kb_search and avenlo_kb_read not to duplicate indexed KB content into avenlo_memory_remember', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('kb-boundary-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()

    for (const backend of ['raglite', true, false] as const) {
      const dispose = registerKnowledgeTools(agent, {} as never, lifetime.signal, backend)
      const searchDesc = agent.ctx.tools.get('avenlo_kb_search', agent)?.description ?? ''
      const readDesc = agent.ctx.tools.get('avenlo_kb_read', agent)?.description ?? ''
      const outlineDesc = agent.ctx.tools.get('avenlo_kb_outline', agent)?.description ?? ''
      for (const desc of [searchDesc, readDesc, outlineDesc]) {
        expect(desc).toContain('PDF/Office/资料库文档')
        expect(desc).toContain('grep/read')
        expect(desc).toContain('avenlo_memory_search')
        expect(desc).toContain('web_search')
      }
      expect(searchDesc).toContain('avenlo_memory_remember')
      expect(readDesc).toContain('avenlo_memory_remember')
      dispose()
    }

    await ctx.fiber.dispose()
  })
})
