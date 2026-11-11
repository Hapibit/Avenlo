import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'

it('drops an unloaded required registration during refresh and preserves waterfall-only facts', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    const owner = await ctx.plugin({ inject: ['systemPrompt'], apply(plugin: Context) {
      plugin.systemPrompt.context({ name: 'owned', order: 220, required: true, text: 'retired fact' })
    } })
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next()
      return { ...result, contexts: [...result.contexts, { name: 'expert', text: 'waterfall fact' }] }
    })
    const accepted = await ctx.systemPrompt.assemble()
    expect(renderContextSnapshot(accepted)).toContain('retired fact')
    await owner.dispose()
    const refreshed = ctx.systemPrompt.refreshContext(accepted)
    expect(renderContextSnapshot(refreshed)).not.toContain('retired fact')
    expect(renderContextSnapshot(refreshed)).toContain('waterfall fact')
  } finally { await ctx.fiber.dispose() }
})
