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

it('drops unloaded optional registrations across chained refreshes while keeping active and waterfall contexts', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    let activeRevision = 1
    let optionalRevision = 1
    const optionalOwner = await ctx.plugin({ inject: ['systemPrompt'], apply(plugin: Context) {
      plugin.systemPrompt.context({
        name: 'optional-temp',
        order: 100,
        text: () => `optional fact v${optionalRevision}`,
      })
    } })
    ctx.systemPrompt.context({
      name: 'optional-active',
      order: 110,
      text: () => `active optional v${activeRevision}`,
    })
    ctx.systemPrompt.context({
      name: 'required-active',
      order: 120,
      required: true,
      text: () => `active required v${activeRevision}`,
    })
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next()
      return { ...result, contexts: [...result.contexts, { name: 'expert', text: 'waterfall fact' }] }
    })

    const accepted = await ctx.systemPrompt.assemble()
    expect(renderContextSnapshot(accepted)).toContain('optional fact v1')
    expect(renderContextSnapshot(accepted)).toContain('active optional v1')
    expect(renderContextSnapshot(accepted)).toContain('active required v1')
    expect(renderContextSnapshot(accepted)).toContain('waterfall fact')

    // First refresh while optional-temp is still registered, plus a newly added required provider.
    activeRevision = 2
    optionalRevision = 2
    const lateRequiredOwner = await ctx.plugin({ inject: ['systemPrompt'], apply(plugin: Context) {
      plugin.systemPrompt.context({ name: 'late-required', order: 130, required: true, text: 'late required fact' })
    } })
    const firstRefreshed = ctx.systemPrompt.refreshContext(accepted)
    expect(renderContextSnapshot(firstRefreshed)).toContain('optional fact v2')
    expect(renderContextSnapshot(firstRefreshed)).toContain('active optional v2')
    expect(renderContextSnapshot(firstRefreshed)).toContain('active required v2')
    expect(renderContextSnapshot(firstRefreshed)).toContain('late required fact')
    expect(renderContextSnapshot(firstRefreshed)).toContain('waterfall fact')

    // Unload both the original optional provider and the late required provider, then refresh again.
    await optionalOwner.dispose()
    await lateRequiredOwner.dispose()
    activeRevision = 3
    const secondRefreshed = ctx.systemPrompt.refreshContext(firstRefreshed)
    const snapshot = renderContextSnapshot(secondRefreshed)
    expect(snapshot).not.toContain('optional fact')
    expect(snapshot).not.toContain('late required fact')
    expect(snapshot).toContain('active optional v3')
    expect(snapshot).toContain('active required v3')
    expect(snapshot).toContain('waterfall fact')
  } finally { await ctx.fiber.dispose() }
})
