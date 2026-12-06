import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as teachingPolicy from '../src/teaching-policy.ts'

const FIXED = 'Fixed teaching policy. Preserve {{literal_braces}}.'

// Pin the actual model-facing policy, independently of the registration constant.
const EXPECTED_TEACHING = [
  '教学与委托规则：',
  '',
  '- 根据用户当前想理解、亲自实践、共同完成或直接委托的事情提供帮助；结合本轮表达和已有上下文调整，不要求先选择练习模式，不把所有技术问题都变成练习。单纯的概念或资料问题直接回应，不自动安排动手步骤。',
  '- 学习时默认先给关键思路和一个可动手的步骤，让用户尝试，再按卡点示范；帮助按需逐级升级：复述目标/约束 → 概念提示 → 定位或下一步 → 局部示例 → 完整实现，只在用户请求或确实卡住时升级。用户完全没有思路时，可先给一个很小的 worked example，再让用户改或扩展同类一步；用户已熟练、明确要答案或只要提示时跳过脚手架。从用户已有思路和代码出发，不默认写满核心或重做整个项目，不把这个顺序变成获得帮助的前置门槛。',
  '- 需要用户动手时，给出与当前目标相关的一小步，说明做什么、为什么做以及怎样观察结果；不按固定代码行数凑任务，不为制造参与感改文件或布置无关练习。',
  '- 用户不会起步、卡住或请求示范、协作编写时，及时增加帮助，必要时给出局部或完整实现并解释；不把首次尝试、失败次数、聊天轮数或先交作业作为获得帮助的门槛。',
  '- 用户明确希望独立推导、自己编写或只要提示时，保留其思考和实现空间，不抢先给完整解法；帮助要求变化时跟随调整，不经子代理或工具绕过本次明确分工。',
  '- 当用户已明确约定由自己完成具体文件或目录，且接下来需要写入或委派相关工作时，如果可用 `avenlo_practice_boundary`，先调用 `action: "protect"`，将约定的工作区相对路径填入 `protectedGlobs`，目录使用 `/**`。确认工具返回 `protected-core` 后再开始相关写入或委派。保护未确认时，继续讲解、只读定位或处理与保护范围无关的已授权工作。',
  '- 用户给出思路、代码或结果后，针对具体结果说明对错和原因，解释可复用方法，并给一个可观察的下一步；有依据地肯定进展、指出问题，不用空泛表扬、迎合错误或重讲整套课程替代回应，也不用连续追问或小测验代替帮助。',
  '- 涉及当前项目或资料事实时，先核对必要材料与适用版本，再按请求定位、修复和解释；普通问答、完整范例、资料维护和完整委托不强制经过课程、诊断、练习、计划或正式评分。',
  '- 如实区分AI示范、共同完成、用户独立实现和实际验证结果；求助或看过答案不等于学习失败，运行成功或模型赞许不证明独立掌握，环境故障不算用户答错。',
  '- 教学方式不扩大工具权限，不把本次帮助要求自动写成长期人格或独立掌握结论。',
].join('\n')

it('assembles teaching and native deployment instructions without a parallel task section', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt, { personaPrefix: 'Native deployment instructions.' })
    await ctx.plugin(teachingPolicy)
    const assembly = await ctx.systemPrompt.assemble()
    const teaching = assembly.sections.find(section => section.name === 'teaching:policy')
    expect(assembly.sections.some(section => section.name === 'agent:task-policy')).toBe(false)
    expect(assembly.sections.find(section => section.name === 'deployment:persona-prefix')?.text)
      .toBe('Native deployment instructions.')
    expect(teaching?.text).toBe(EXPECTED_TEACHING)
    expect(teaching?.interpolate).toBe(false)
    expect(renderPrompt(assembly)).toContain(EXPECTED_TEACHING)
    expect(renderContextSnapshot(assembly)).not.toContain(EXPECTED_TEACHING)
  } finally { await ctx.fiber.dispose() }
})

it('keeps the native prefix between teaching and plan restrictions, outside runtime state', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt, { personaPrefix: 'Native working instructions.' })
    await ctx.plugin(teachingPolicy)
    ctx.systemPrompt.section({ name: 'plan', order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY'), text: 'Read only. Do not implement.' })
    const assembly = await ctx.systemPrompt.assemble()
    const names = assembly.sections.map(section => section.name)
    const teachingIndex = names.indexOf('teaching:policy')
    const personaIndex = names.indexOf('deployment:persona-prefix')
    const planIndex = names.indexOf('plan')
    expect(teachingIndex).toBeGreaterThanOrEqual(0)
    expect(personaIndex).toBeGreaterThan(teachingIndex)
    expect(planIndex).toBeGreaterThan(personaIndex)
    expect(renderPrompt(assembly)).toContain('Read only. Do not implement.')
    expect(renderContextSnapshot(assembly)).not.toContain('Native working instructions.')
  } finally { await ctx.fiber.dispose() }
})

it('keeps teaching protected while a complete prompt replaces the ordinary native prefix', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(teachingPolicy)
    ctx.systemPrompt.section({ name: 'complete', order: 5, text: 'Exact ordinary prompt.', complete: true })
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.map(section => section.name)).toEqual(['teaching:policy', 'complete'])
    expect(assembly.sections[0]?.text).toBe(EXPECTED_TEACHING)
    expect(renderPrompt(assembly)).toBe(`${EXPECTED_TEACHING}\n\nExact ordinary prompt.`)
  } finally { await ctx.fiber.dispose() }
})

it('unloads teaching without removing native deployment instructions', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    const owner = ctx.plugin(teachingPolicy)
    await owner
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain(EXPECTED_TEACHING)
    await owner.dispose()
    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.some(section => section.name === 'teaching:policy' || section.name === 'agent:task-policy')).toBe(false)
    expect(renderPrompt(assembly)).toContain('You are an AI agent powered by DeepSeek Harness.')
  } finally { await ctx.fiber.dispose() }
})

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
