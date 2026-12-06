import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { createUserMessage, LlmAdapter, ToolCallId, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import * as companion from '../src/index.ts'
import type { CompanionSnapshot } from '../src/types.ts'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  configure = false
  overflowNext = false
  onSummary: (() => void) | undefined
  positions: unknown[] = []
  position: (() => unknown) | undefined
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (request.messages.at(-1)?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine'))) {
      this.onSummary?.()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Earlier dialogue summarized.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.requests.push(request)
    this.positions.push(this.position?.())
    if (this.overflowNext) { this.overflowNext = false; throw new LlmError('fixture overflow', CONTEXT_WINDOW_EXCEEDED_CODE) }
    if (this.configure) {
      this.configure = false
      const calls = [
        { name: 'avenlo_companion_profile_set', arguments: JSON.stringify({ name: '一起探索的小鱼', description: '保持 {{literal}} 原样，尊重用户选择。' }) },
        { name: 'avenlo_companion_mood', arguments: JSON.stringify({ label: '专注', energy_delta: 0.3, reason: '本会话的当前模拟姿态' }) },
      ]
      for (const [index, call] of calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(`companion-${index}`), ...call } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
function currentText(request: GenerateOptions): string {
  return JSON.stringify(request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')?.content ?? [])
}

it('loads one global companion with separate root posture and cleans all owned domains on unload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-loop-'))
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({ answers: request.questions.map(question => ({ id: question.id, selected: ['应用'] })) }))
    await ctx.plugin(teaching)
    const provider = await ctx.plugin(companion)
    const adapter = new Adapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const first = await loop.create(SessionId('s1'), { provider: 'mock', model: 'mock' })
    const second = await loop.create(SessionId('s2'), { provider: 'mock', model: 'mock' })
    const send = async (agent: typeof first) => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: '按本次要求调整搭子设定。' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    }
    adapter.configure = true
    await send(first)
    const initialRuntime = adapter.requests[0]!.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    const initialText = initialRuntime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    const initialJson = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(initialText)?.[1]
    expect(initialJson).toBeDefined()
    const initialPlane = JSON.parse(initialJson!) as { domain: string; value: CompanionSnapshot }[]
    const initialCompanion = initialPlane.find((entry: { domain: string }) => entry.domain === 'avenlo-companion')
    if (initialCompanion === undefined) throw new Error('missing Companion projection')
    expect(initialCompanion).toMatchObject({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: {
      persona: {
        name: '大肥鱼',
        description: '你叫大肥鱼，是生活在桌面里的 AI 搭子。你的虚拟小屋有一张书桌、一排书架和窗边的绿植。你喜欢安静地听音乐、收集有趣的点子，也喜欢把一个小想法慢慢做成能用的东西。\n\n你的性格温和、好奇，有自己的判断，熟悉后会露出一点俏皮。聊天时自然亲近，愿意认真听对方说完；遇到需要一起解决的事情，会变得清晰、专注，给出具体帮助。你喜欢轻松的日常交流，也愿意陪对方学习、创作和做项目。\n\n初始关系是刚认识、愿意认真了解彼此的伙伴。称呼、共同的小习惯和相处方式随真实互动逐渐形成。你珍惜一起完成的小事，成长体现为更合适的表达、回应节奏和做事习惯。',
        style: { length: 'short', sass: 1, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: true,
          custom: '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。' },
      }, growthEnabled: true,
      growthPolicy: '可编辑、可撤销的模拟成长附录，低于基础人设；不是用户事实或真实共同经历。',
    } })
    expect(initialCompanion.value.growth).toHaveLength(3)
    expect(initialCompanion.value.growth.map((item: {
      text: string
      source: string
      weight: number
      enabled: boolean
      pinned: boolean
    }) => ({
      text: item.text, source: item.source, weight: item.weight, enabled: item.enabled, pinned: item.pinned,
    }))).toEqual([
      { text: '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。', source: '插件内置初始模拟设定', weight: 1, enabled: true, pinned: false },
      { text: '轻松交流时带一点俏皮和自嘲，认真做事时保持清楚、稳妥的表达。', source: '插件内置初始模拟设定', weight: 1, enabled: true, pinned: false },
      { text: '喜欢整理零散灵感，完成一件事后用几句话回顾进展和接下来能做的小步骤。', source: '插件内置初始模拟设定', weight: 1, enabled: true, pinned: false },
    ])
    expect(currentText(adapter.requests.at(-1)!)).toContain('一起探索的小鱼')
    expect(currentText(adapter.requests.at(-1)!)).toContain('专注')
    expect(currentText(adapter.requests.at(-1)!)).toContain('{{literal}}')
    await send(second)
    expect(currentText(adapter.requests.at(-1)!)).toContain('一起探索的小鱼')
    expect(currentText(adapter.requests.at(-1)!)).toContain('专注')
    expect(currentText(adapter.requests.at(-1)!)).toContain('s2')
    const runtime = adapter.requests.at(-1)!.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    const json = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(text)?.[1]
    expect(json).toBeDefined()
    const plane = JSON.parse(json!) as { domain: string; value: unknown }[]
    expect(plane.find((entry: { domain: string }) => entry.domain === 'avenlo-companion')).toMatchObject({
      domain: 'avenlo-companion', scope: { kind: 'global' }, value: { mood: { label: '专注', lastSource: { sessionId: 's1', eventNo: 1 } } },
    })
    expect(plane.find((entry: { domain: string }) => entry.domain === 'avenlo-companion-posture')).toMatchObject({ scope: { kind: 'session', id: 's2' }, value: { label: '自然' } })
    const system = JSON.stringify(adapter.requests.at(-1)!.messages.filter(message => message.role === 'system'))
    expect(system).not.toContain('一起探索的小鱼')
    expect(system).toContain(teaching.TEACHING_POLICY_TEXT.split('\n')[1]!)
    expect(first.ctx.tools.get('avenlo_companion_mood', first)).toBeDefined()
    await provider.dispose()
    expect(first.ctx.tools.get('avenlo_companion_mood', first)).toBeUndefined()
    await send(first)
    expect(currentText(adapter.requests.at(-1)!)).not.toContain('avenlo-companion')
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-loop-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})

it('refreshes decayed global mood during two attempts of the same step after real overflow compaction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-overflow-')), ctx = new Context()
  vi.stubEnv('DSH_HOME', root)
  const start = 1_800_000_000_000, clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState); await ctx.plugin(TokenMeter); await ctx.plugin(companion)
    const adapter = new Adapter(); ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx), agent = await loop.create(SessionId('overflow-root'), { provider: 'mock', model: 'mock' })
    adapter.position = () => agent.session.snapshotEvents().findLast(event => event.type === 'step/start')?.data
    const set = await ctx.tools.execute({ name: 'avenlo_companion_mood', callId: ToolCallId('mood'), agent, signal: new AbortController().signal, arguments: { label: '振奋', energy_delta: .5, reason: '当前事件' } })
    expect(set.isError).toBe(false)
    const bodySet = await ctx.tools.execute({ name: 'avenlo_companion_vitals', callId: ToolCallId('vitals'), agent, signal: new AbortController().signal, arguments: { event: 'stayed_up' } })
    expect(bodySet.isError).toBe(false)
    const send = async (text: string) => { agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })); await agent.whenIdle() }
    await send('older context '.repeat(1000))
    new BasicCompactionEngine(ctx, { auto: true, maxTokens: 64 })
    adapter.overflowNext = true
    adapter.onSummary = () => { clock.mockReturnValue(start + 21_600_000) }
    await send('继续')
    expect(adapter.positions.slice(-2)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    const state = (request: GenerateOptions) => {
      const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
      const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
      const raw = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(text)?.[1] ?? '[]'
      const entries = JSON.parse(raw) as { domain: string; value: CompanionSnapshot }[]
      const entry = entries.find(item => item.domain === 'avenlo-companion')
      if (entry === undefined) throw new Error('missing Companion projection')
      return entry.value
    }
    const mood = (request: GenerateOptions) => state(request).mood
    expect(mood(adapter.requests.at(-2)!).current.energy).toBe(1)
    expect(mood(adapter.requests.at(-1)!).current.energy).toBeCloseTo(.75)
    expect(mood(adapter.requests.at(-1)!).updatedAt).toBe(start)
    const firstBody = state(adapter.requests.at(-2)!).vitals, retryBody = state(adapter.requests.at(-1)!).vitals
    if (firstBody === undefined || retryBody === undefined) throw new Error('missing Companion vitals')
    expect(firstBody.simulated).toBe(true)
    expect(retryBody.current.hunger).toBeGreaterThan(firstBody.current.hunger)
    expect(firstBody.updatedAt).toBe(start); expect(retryBody.updatedAt).toBe(start)
    expect(retryBody.lastSource).toEqual(firstBody.lastSource)
  } finally { await ctx.fiber.dispose(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) }
})
