/**
 * Dual-route deferred tool loading, local BM25 search, live activation, and HMR disposal tests
 * for `AvenloToolDeferralService` (`@deepseek-ai/dsh-avenlo-explain/tool-deferral`).
 */

import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  measureToolDeferralSavings,
  searchDeferredTools,
  tokenizeToolSearchText,
} from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const simpleOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

describe('AvenloToolDeferralService', () => {
  it('tokenizes English identifiers, camelCase, snake_case, and Chinese bigrams cleanly', () => {
    const tokens = tokenizeToolSearchText('avenlo_graph_patch 画架构图')
    expect(tokens).toContain('avenlo')
    expect(tokens).toContain('graph')
    expect(tokens).toContain('patch')
    expect(tokens).toContain('架构')
    expect(tokens).toContain('构图')
  })

  it('ranks deferred tools by exact name, category, and bilingual keywords', () => {
    const entries = [
      {
        name: 'avenlo_graph_patch',
        category: 'graph',
        description: '增量修改架构图和流程图节点。',
        keywords: ['画图', '图工作台', 'canvas'],
        parametersSummary: '(path, expected_hash, ops)',
        activated: false,
      },
      {
        name: 'avenlo_pet_action',
        category: 'pet',
        description: '控制桌面宠物播放动作。',
        keywords: ['桌宠', '宠物', 'pet'],
        parametersSummary: '(pet_id?, name, appearance_revision)',
        activated: false,
      },
    ]
    const graphHits = searchDeferredTools(entries, '画图')
    expect(graphHits[0]?.name).toBe('avenlo_graph_patch')
    const petHits = searchDeferredTools(entries, '桌宠动作', { category: 'pet' })
    expect(petHits.map(hit => hit.name)).toEqual(['avenlo_pet_action'])
  })

  it('defers non-core tools on Turn 1 and dynamically activates them on avenlo_tools_search', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop.create(SessionId('deferral-root-1'), { provider: 'mock', model: 'mock' })
      const coreTool = defineTool({
        name: 'avenlo_memory_search',
        description: 'Core memory search tool.',
        parameters: { query: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      const deferredGraph = defineTool({
        name: 'avenlo_graph_patch',
        description: 'Patch a graph file incrementally.',
        parameters: { path: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      const deferredPet = defineTool({
        name: 'avenlo_pet_action',
        description: 'Trigger a desktop pet animation.',
        parameters: { name: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })

      const deferral = ctx.get('avenloToolDeferral')
      expect(deferral).toBeDefined()
      const disposeCore = deferral!.registerAgentTool(agent, coreTool, { category: 'memory', eager: true })
      const disposeGraph = deferral!.registerAgentTool(agent, deferredGraph, { category: 'graph', keywords: ['画图', 'diagram'] })
      const disposePet = deferral!.registerAgentTool(agent, deferredPet, { category: 'pet', keywords: ['桌宠'] })

      // Turn 1: core + search tool are visible; deferred tools contribute 0 schema bytes.
      const turn1Names = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(turn1Names).toContain('avenlo_memory_search')
      expect(turn1Names).toContain(AVENLO_TOOLS_SEARCH_NAME)
      expect(turn1Names).not.toContain('avenlo_graph_patch')
      expect(turn1Names).not.toContain('avenlo_pet_action')

      // Search for graph tool -> promotes avenlo_graph_patch live into agent.ctx.tools.
      const res = await ctx.tools.execute({
        callId: ToolCallId('call-search-1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: '画图' },
        agent,
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
      const afterNames = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(afterNames).toContain('avenlo_graph_patch')
      expect(afterNames).not.toContain('avenlo_pet_action')

      // Promoted tool executes normally through the standard tool pipeline.
      const execGraph = await ctx.tools.execute({
        callId: ToolCallId('call-graph-1'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'a.graph.json' },
        agent,
        signal: new AbortController().signal,
      })
      expect(execGraph.isError).toBe(false)

      // Disposing removes both deferred and promoted tools cleanly.
      disposeGraph()
      disposePet()
      disposeCore()
      const finalNames = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(finalNames).not.toContain('avenlo_graph_patch')
      expect(finalNames).not.toContain(AVENLO_TOOLS_SEARCH_NAME)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports accurate static schema byte and token savings', () => {
    const sampleDefs = [
      ...[...DEFAULT_EAGER_AVENLO_TOOLS].filter(name => name !== AVENLO_TOOLS_SEARCH_NAME).map(name => ({
        name,
        description: 'Core eager tool description',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      })),
      ...Array.from({ length: 24 }, (_, idx) => ({
        name: `avenlo_pet_tool_${String(idx)}`,
        description: 'Detailed domain-specific deferred tool description with parameter guidance and rules.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Identifier' },
            payload: { type: 'string', description: 'Structured command payload' },
          },
        },
      })),
    ]
    const report = measureToolDeferralSavings(sampleDefs)
    expect(report.totalTools).toBe(31)
    expect(report.eagerTools).toBe(7)
    expect(report.deferredTools).toBe(24)
    expect(report.savedPercent).toBeGreaterThan(50)
    expect(report.estimatedDeferredTurn1Tokens).toBeLessThan(report.estimatedFullTokens)
  })
})
