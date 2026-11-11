import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'

const FIXED = 'Fixed teaching policy. Preserve {{literal_braces}}.'

it.each([false, true])('restores registered teaching text after waterfall deletion, complete=%s', async (complete) => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    ctx.systemPrompt.section({ name: 'teaching:policy', order: -500, text: FIXED, interpolate: false })
    if (complete) ctx.systemPrompt.section({ name: 'complete', order: 5, text: 'Exact ordinary prompt.', complete: true })
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const policy = assembly.sections.find(section => section.name === 'teaching:policy')
      if (policy !== undefined) policy.text = 'mutated teaching policy'
      const result = await next()
      return { ...result, sections: [] }
    })
    const assembly = await ctx.systemPrompt.assemble()
    const names = assembly.sections.map(section => section.name)
    expect(assembly.sections.find(section => section.name === 'teaching:policy')?.text).toBe(FIXED)
    expect(renderPrompt(assembly)).toContain(FIXED)
    if (complete) expect(names).toEqual(['teaching:policy', 'complete'])
    else expect(names[0]).toBe('teaching:policy')
  } finally { await ctx.fiber.dispose() }
})

it('places teaching after the existing identity and before the deployment persona', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    expect(ctx.systemPrompt.getSectionOrder('TEACHING_POLICY')).toBe(-500)
    ctx.systemPrompt.section({ name: 'teaching:policy', order: -500, text: FIXED, interpolate: false })
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.slice(0, 3).map(section => section.name)).toEqual([
      'harness:identity', 'teaching:policy', 'deployment:persona-prefix',
    ])
  } finally { await ctx.fiber.dispose() }
})
