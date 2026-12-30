/**
 * Verification of `avenlo_explain_widget` Layer-2 negative-boundary hints,
 * inline-handler policy guidance, and static chat-only preset isolation.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as explainPlugin from '../src/index.ts'
import { EXPLAIN_TOOL_NAME } from '../src/types.ts'
import { createPresetRootAgent } from './_helpers.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('explain tool-routing Layer-2 boundaries and static preset isolation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
  })

  it('enforces Layer-2 negative-boundary redirection hints on avenlo_explain_widget and static chat-only preset isolation', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)

    const standardHandle = await createPresetRootAgent(ctx, 'routing-standard', { agentPreset: 'standard' })
    const chatHandle = await createPresetRootAgent(ctx, 'routing-chat', { agentPreset: 'chat' })
    cleanups.push(() => standardHandle.dispose(), () => chatHandle.dispose())

    expect(ctx.tools.get(EXPLAIN_TOOL_NAME, standardHandle.agent)).toBeUndefined()
    const explainDef = ctx.tools.get(EXPLAIN_TOOL_NAME, chatHandle.agent)
    expect(explainDef).toBeDefined()
    for (const token of ['交互动画/滑块/实验台/图解', 'avenlo_graph_write', '勿回退纯 Mermaid']) {
      expect(explainDef?.description, `avenlo_explain_widget missing "${token}"`).toContain(token)
    }
    const htmlDesc = (explainDef?.parameters as { properties?: Record<string, { description?: string }> } | undefined)
      ?.properties?.html?.description
    expect(htmlDesc).toContain('addEventListener')
    expect(htmlDesc).toContain('on*')
  })
})
