import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { renderMemoryContext } from '../src/companion-context.ts'
import { LIVE_INSTRUCTIONS_TEMPLATE, renderLiveInstructions } from '../src/prompts.ts'

describe('voice Reconsider 5-step situational gating and 4-tier speech expression policy', () => {
  it('embeds Reconsider 5-step gate and 4 speech modes into LIVE_INSTRUCTIONS_TEMPLATE without breaking existing contracts', () => {
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Reconsider 5-step situational gate')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Validity')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Boundary')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Value')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Timing')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Scope')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Scoped-Implicit')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Scoped-Explicit')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('Ask-First')

    const rendered = renderLiveInstructions('<companion>Name: 大肥鱼</companion>')
    expect(rendered).toContain('Scoped-Implicit')
  })

  it('includes compact Reconsider reminder in renderMemoryContext while preserving single <memory> wrapper and empty degradation', () => {
    const ctx = new Context()
    const key: string = 'avenloMemoryContext'
    ctx.provide(key, {
      renderForSession: () => '- [user_fact] 喜欢直接给结论',
    })
    const block = renderMemoryContext(ctx, 's1')
    expect(block).toContain('Reconsider 5-step gate')
    expect(block).toContain('Scoped-Implicit')
    expect(block).toContain('Ask-First')
    expect(block.match(/<memory>/g)).toHaveLength(1)
    expect(block.match(/<\/memory>/g)).toHaveLength(1)
  })
})
