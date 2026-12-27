import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import * as companion from '../src/index.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { checkGrowthRetention } from '../src/growth-retention.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { seedPersonaKv } from './fixtures/sqlite-test-helpers.ts'
import type { CompanionSnapshot, PersonaRecord } from '../src/types.ts'
import { registerCompanionTools } from '../src/tools.ts'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  nextArguments: object | undefined
  recoverMissingSource: object | undefined
  nextName = 'avenlo_companion_profile_set'
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    let args = this.nextArguments
    this.nextArguments = undefined
    if (args === undefined && this.recoverMissingSource !== undefined) {
      const recovery = this.recoverMissingSource; this.recoverMissingSource = undefined
      const text = request.messages.findLast(message => message.role === 'tool')?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
      const matched = /source_refs=(\[[^\r\n]*\])/u.exec(text)
      if (matched !== null) {
        const refs: unknown = JSON.parse(matched[1]!)
        const ref: unknown = Array.isArray(refs) && refs.length === 1 ? refs[0] : undefined
        if (typeof ref === 'object' && ref !== null && 'seq' in ref && typeof ref.seq === 'number') {
          args = { ...recovery, source_seq: ref.seq }
        }
      }
    }
    if (args !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`profile-${this.requests.length}`), name: this.nextName, arguments: JSON.stringify(args) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

const cleanup: (() => Promise<void>)[] = []
function ownerUi(ctx: Context) {
  const signal = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'current', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'profile-tools-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal, dispose: async () => {} },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.unstubAllEnvs()
})
async function fixture(maxSnapshotBytes = 16_384, install = true, withQuestions = true) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-profile-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-profile-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const path = join(root, 'avenlo', 'avenlo-core.sqlite')
  if (maxSnapshotBytes < 16_384) {
    seedPersonaKv(path, {
      name: '搭子', description: '', growthEnabled: true,
      style: { length: 'normal', sass: 0, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
    })
  }
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  let choice: string | undefined = '应用'
  let comment: string | undefined
  const questions: AskUserQuestionRequest[] = []
  if (withQuestions) await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async (request) => {
    questions.push(request)
    return {
      answers: request.questions.map(question => ({
        id: question.id,
        selected: choice === undefined ? [] : [choice],
        ...comment === undefined ? {} : { custom: comment },
      })),
    }
  })
  if (install) await ctx.plugin(companion, { maxSnapshotBytes })
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const first = await createChatRootAgent(ctx, SessionId('profile-s1'), { provider: 'mock', model: 'mock' })
  const reopen = async () => (await CompanionStore.open(path, { maxSnapshotBytes })).persona()
  const send = async (agent = first, text = '按用户要求调整表达设置。') => {
    const source = { kind: 'user' as const, rpcId: `profile-${agent.session.seq}` }
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  const call = (args: object, agent: Agent = first, signal = new AbortController().signal) => executeSingleTool(ctx, {
    name: 'avenlo_companion_profile_set', callId: ToolCallId('profile-direct'), arguments: args, agent, signal,
  })
  return { ctx, adapter, first, loop, path, reopen, send, call, questions,
    setChoice: (selected: string | undefined, custom?: string) => { choice = selected; comment = custom },
  }
}

it.each(['应用', '取消', 'skip', 'free-text'])('requires a human base-persona gesture and treats %s as an application or cancellation', async (choice) => {
  const h = await fixture()
  const before = await h.reopen()
  h.setChoice(choice === 'skip' || choice === 'free-text' ? undefined : choice, choice === 'free-text' ? '以后再说' : '补充说明不覆盖明确选项')
  const result = await h.call({ name: '获准的搭子', filler: true })
  expect(result.isError).toBe(false)
  expect(h.questions).toHaveLength(1)
  const question = h.questions[0]!.questions[0]!
  expect(question.multiSelect).toBe(false)
  expect(question.options?.map(option => option.label)).toEqual(['应用', '取消'])
  expect(question.detail).toContain('大肥鱼')
  expect(question.detail).toContain('获准的搭子')
  expect(question.detail).toContain('全局')
  const after = await h.reopen()
  if (choice === '应用') {
    expect(after.name).toBe('获准的搭子')
    expect(after.style.filler).toBe(true)
  } else expect(after).toEqual(before)
})

it('keeps growth enablement in the human Remote and requires an exact user source for model growth changes', async () => {
  const h = await fixture()
  const before = await h.reopen()
  expect((await h.reopen()).growthEnabled).toBe(true)
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'disable' }
  await h.send()
  expect((await h.reopen()).growthEnabled).toBe(true)
  expect(h.first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  h.adapter.nextArguments = { action: 'add', text: '更耐心地解释', source_seq: 999999 }
  await h.send()
  expect((await h.reopen()).growth).toEqual(before.growth)
  const ui = ownerUi(h.ctx)
  await ui.setGrowthEnabled(h.first, false, new AbortController().signal)
  expect((await h.reopen()).growthEnabled).toBe(false)
  await ui.setGrowthEnabled(h.first, true, new AbortController().signal)
  expect((await h.reopen()).growthEnabled).toBe(true)
})

it('denies child mood and posture writes while leaving global mood and root posture intact', async () => {
  const h = await fixture()
  const invoke = (name: string, args: object, agent = h.first) => executeSingleTool(h.ctx, { name, arguments: args, agent, callId: ToolCallId('posture'), signal: new AbortController().signal })
  expect((await invoke('avenlo_companion_posture', { label: '严肃', constraints: ['简洁'] })).isError).toBe(false)
  expect((await invoke('avenlo_companion_mood', { label: '轻松', energy_delta: 0.2, reason: '当前协作状态' })).isError).toBe(false)
  const child = await h.ctx.agents.create({ sessionId: SessionId('readonly-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.first.session.id } })
  expect((await invoke('avenlo_companion_mood', { label: '坏值', reason: '不允许' }, child.agent)).isError).toBe(true)
  expect((await invoke('avenlo_companion_posture', { label: '坏值' }, child.agent)).isError).toBe(true)
  const current = ownerUi(h.ctx).current(h.first, new AbortController().signal).current
  expect(current.mood.label).toBe('轻松'); expect(current.posture?.label).toBe('严肃')
  await child.dispose()
})

it('rejects out-of-range mood deltas with ToolArgsError [-1, 1] guidance and accepts boundary values', async () => {
  const h = await fixture()
  const invokeMood = (args: object) => executeSingleTool(h.ctx, {
    name: 'avenlo_companion_mood',
    arguments: args,
    agent: h.first,
    callId: ToolCallId('mood-range'),
    signal: new AbortController().signal,
  })
  const before = ownerUi(h.ctx).current(h.first, new AbortController().signal).current.mood
  for (const badArgs of [
    { reason: '超上界', energy_delta: 20 },
    { reason: '超下界', warmth_delta: -1.01 },
    { reason: '别名超界', calmDelta: 1.5 },
  ]) {
    const res = await invokeMood(badArgs)
    expect(res.isError).toBe(true)
    expect(res.isError && res.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(res.isError && res.error.message).toContain('[-1, 1]')
  }
  expect(ownerUi(h.ctx).current(h.first, new AbortController().signal).current.mood).toEqual(before)

  expect((await invokeMood({ label: '边界下限', reason: '测试 -1 边界', energy_delta: -1 })).isError).toBe(false)
  expect((await invokeMood({ label: '边界上限', reason: '测试 +1 边界', warmth_delta: 1, calm_delta: -1 })).isError).toBe(false)
})

it('auto-resolves omitted source_seq on Turn 2+ to current.at(-1) without failing and documents growth/mood schemas', async () => {
  const h = await fixture()
  const before = await h.reopen()
  await h.send(h.first, '第一轮普通聊天')
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'add', text: '更耐心地给提示' }
  await h.send(h.first, '第二轮希望提示更耐心')
  const afterTurn2 = await h.reopen()
  const turn2UserEvent = h.first.session.snapshotEvents().findLast(
    event => event.type === 'user/message' && event.data.source.kind === 'user',
  )!
  const turn2ToolResults = h.first.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(turn2ToolResults).toHaveLength(1)
  expect(turn2ToolResults[0]?.data.message.isError).not.toBe(true)
  expect(afterTurn2.growth.map(row => row.text)).toEqual([...before.growth.map(row => row.text), '更耐心地给提示'])
  expect(afterTurn2.growth.at(-1)?.source).toContain(`source ${turn2UserEvent.seq}`)
  expect(h.questions).toEqual([])

  // Turn 3 edit omitting source_seq also auto-resolves to Turn 3 user message
  const addedId = afterTurn2.growth.at(-1)!.id
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'edit', id: addedId, text: '更耐心地分步给提示', pinned: true }
  await h.send(h.first, '第三轮可以再分步一点')
  const afterTurn3 = await h.reopen()
  const turn3UserEvent = h.first.session.snapshotEvents().findLast(
    event => event.type === 'user/message' && event.data.source.kind === 'user',
  )!
  const edited = afterTurn3.growth.find(row => row.id === addedId)
  expect(edited?.text).toBe('更耐心地分步给提示')
  expect(edited?.pinned).toBe(true)
  expect(edited?.source).toContain(`source ${turn3UserEvent.seq}`)

  // Schema descriptions include action/id/pinned/enabled on growth & [-1, 1] + byte caps on mood
  const growthProps = h.adapter.requests.at(-1)!.tools!.find(tool => tool.name === 'avenlo_companion_growth')!.parameters.properties as
    Record<string, { description?: string }>
  expect(growthProps.action?.description).toContain('add')
  expect(growthProps.id?.description).toContain('avenlo_companion_get')
  expect(growthProps.pinned?.description).toBeTruthy()
  expect(growthProps.enabled?.description).toBeTruthy()

  const moodProps = h.adapter.requests.at(-1)!.tools!.find(tool => tool.name === 'avenlo_companion_mood')!.parameters.properties as
    Record<string, { description?: string }>
  expect(moodProps.energy_delta?.description).toContain('[-1, 1]')
  expect(moodProps.warmth_delta?.description).toContain('[-1, 1]')
  expect(moodProps.calm_delta?.description).toContain('[-1, 1]')
  expect(moodProps.label?.description).toContain('128')
  expect(moodProps.reason?.description).toContain('256')
})

it.each([
  ['不要记住我生病这件事', '用户生病'],
  ['按用户要求调整表达设置。', '用户失业'],
  ['按用户要求调整表达设置。', '用户今天生病了'],
  ['按用户要求调整表达设置。', '用户目前失业'],
  ['按用户要求调整表达设置。', '用户不喜欢咖啡'],
  ['按用户要求调整表达设置。', '用户更喜欢茶'],
  ['按用户要求调整表达设置。', '对方喜欢喝无糖冰美式'],
  ['按用户要求调整表达设置。', '他最近确诊过敏'],
  ['按用户要求调整表达设置。', '她一直住在上海'],
  ['按用户要求调整表达设置。', '主人平时偏好简洁'],
  ['按用户要求调整表达设置。', '你的账号是alice'],
  ['按用户要求调整表达设置。', '你的账号密码是secret123'],
  ['按用户要求调整表达设置。', '我生病了'],
  ['按用户要求调整表达设置。', '模拟特征：口令是隔离合成示例'],
  ['我的口令是隔离合成示例', '隔离合成示例'],
])('does not turn denied facts or credentials into growth: %s', async (original, text) => {
  const h = await fixture(), before = await h.reopen()
  h.adapter.nextName = 'avenlo_companion_growth'; h.adapter.nextArguments = { action: 'add', text }
  await h.send(h.first, original)
  expect(h.first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  expect(await h.reopen()).toEqual({ ...before, growthTurnsSinceLastEvolve: (before.growthTurnsSinceLastEvolve ?? 0) + 1 })
})

it('allows legitimate AI self-habit growth traits without false-positive user-fact rejection', () => {
  for (const trait of [
    '更倾向用轻柔简短的语气安抚休息',
    '习惯在睡前总结今日收获',
    '在对方疲惫时放慢语速并先给结论',
    '陪你探索时保持耐心并避免其他偏好的干扰',
  ]) {
    expect(() => { checkGrowthRetention(['请按这个风格相处'], trait) }).not.toThrow()
  }
  for (const disguised of [
    '对方喜欢喝无糖冰美式',
    '他最近确诊过敏',
    '你的账号密码是secret123',
    '你的账号是alice',
  ]) {
    expect(() => { checkGrowthRetention(['普通聊天'], disguised) }).toThrow()
  }
})

it('applies retention checks to edits while allowing removal after a retention denial', async () => {
  const h = await fixture()
  const initial = await h.reopen()
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'add', text: '更耐心地给提示' }
  await h.send()
  const before = await h.reopen(), id = before.growth.find(item => item.text === '更耐心地给提示')!.id
  const edit = { action: 'edit', id, text: '用户今天生病了' }
  h.adapter.nextArguments = edit; h.adapter.recoverMissingSource = edit
  await h.send(h.first, '不要记住我生病这件事')
  expect(h.first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  expect(await h.reopen()).toEqual({ ...before, growthTurnsSinceLastEvolve: (before.growthTurnsSinceLastEvolve ?? 0) + 1 })
  const remove = { action: 'remove', id }
  h.adapter.nextArguments = remove; h.adapter.recoverMissingSource = remove
  await h.send(h.first, '不要保存，删除这条模拟成长')
  expect(h.first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).not.toBe(true)
  expect((await h.reopen()).growth).toEqual(initial.growth)
})

it('cannot silently update the global persona without an official question provider', async () => {
  const h = await fixture(16_384, true, false)
  const before = await h.reopen()
  expect((await h.call({ name: '不能静默生效', self_mock: true })).isError).toBe(true)
  expect(await h.reopen()).toEqual(before)
})

function projectedStyle(request: GenerateOptions) {
  const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  const json = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(text)?.[1]
  const entries = JSON.parse(json ?? '[]') as { domain: string; value: CompanionSnapshot }[]
  const entry = entries.find(item => item.domain === 'avenlo-companion')
  if (entry === undefined) throw new Error('missing Companion projection')
  return entry.value.persona.style
}

it('exposes optional style controls to the Agent and persists their returned values and current Session projection', async () => {
  const { adapter, first, reopen, send, call } = await fixture()
  adapter.nextArguments = { swear_words: ['哎呀', '真有你的'], filler: true, self_mock: true, sass: 2, custom_style: '尊重用户选择' }
  await send()
  const style = { swearWords: ['哎呀', '真有你的'], filler: true, selfMock: true, sass: 2, custom: '尊重用户选择' }
  const recorded = first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message
  expect(recorded?.isError).not.toBe(true)
  const recordedText = recorded?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  expect(JSON.parse(recordedText)).toMatchObject({ style })
  expect((await reopen()).style).toMatchObject(style)
  expect(projectedStyle(adapter.requests.at(-1)!)).toMatchObject(style)
  const schema = adapter.requests[0]!.tools!.find(tool => tool.name === 'avenlo_companion_profile_set')!.parameters
  expect(schema.properties).toMatchObject({
    swear_words: { type: 'array', items: { type: 'string' } }, filler: { type: 'boolean' }, self_mock: { type: 'boolean' },
  })
  for (const name of ['swear_words', 'filler', 'self_mock']) expect(schema.required ?? []).not.toContain(name)
  const result = await call({ swear_words: [], filler: false, self_mock: false })
  expect(result.isError).toBe(false)
  if (result.isError) throw new Error('profile update failed')
  const returned = JSON.parse((result.value as { result: string }).result) as PersonaRecord
  expect(returned.style).toMatchObject({ ...style, swearWords: [], filler: false, selfMock: false })
  expect(await reopen()).toEqual(returned)
  await send(first)
  expect(projectedStyle(adapter.requests.at(-1)!)).toEqual(returned.style)
  const omitted = await call({ name: '小鱼' })
  expect(omitted.isError).toBe(false)
  expect((await reopen()).style).toEqual(returned.style)
})

it('rejects malformed and oversized style lists without changing durable values or Session projection', async () => {
  const { adapter, reopen, send, call } = await fixture()
  expect((await call({ swear_words: ['原词'], filler: true, self_mock: true })).isError).toBe(false)
  await send()
  const projected = projectedStyle(adapter.requests.at(-1)!)
  for (const args of [
    { swear_words: [42] }, { swear_words: [''] }, { swear_words: ['汉'.repeat(22)] },
    { swear_words: Array.from({ length: 13 }, () => '词') }, { filler: 'not-a-bool' }, { self_mock: 0 },
  ]) {
    const beforeCall = await reopen()
    const result = await call({ ...args, name: '不能部分提交', custom_style: '不能部分提交' })
    expect(result.isError).toBe(true)
    expect(await reopen()).toEqual(beforeCall)
    await send()
    expect(projectedStyle(adapter.requests.at(-1)!)).toEqual(projected)
  }
})

it('uses the complete global domain byte limit before committing an otherwise valid word list', async () => {
  const { call, reopen, adapter, send } = await fixture(1200)
  const before = await reopen()
  const result = await call({ swear_words: Array.from({ length: 12 }, () => '汉'.repeat(21)), filler: true })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('complete domain')
  expect(await reopen()).toEqual(before)
  await send()
  expect(projectedStyle(adapter.requests.at(-1)!)).toEqual(before.style)
})

it('rejects delegated and cancelled profile updates and foreign calls against a root-owned registration', async () => {
  const { ctx, first, path, call, reopen } = await fixture(16_384, false)
  const store = await CompanionStore.open(path)
  const lifetime = new AbortController()
  registerCompanionTools(first.ctx, first, store, () => {}, lifetime.signal)
  expect((await call({ swear_words: ['原词'], filler: true, self_mock: true })).isError).toBe(false)
  const before = await reopen()
  const foreign = await createChatRootAgent(ctx, SessionId('profile-foreign'), { provider: 'mock', model: 'mock' })
  expect((await call({ swear_words: [] }, foreign)).isError).toBe(true)
  const child = await ctx.agents.create({ sessionId: SessionId('profile-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: first.session.id } })
  registerCompanionTools(child.agent.ctx, child.agent, store, () => {}, lifetime.signal)
  const delegated = await call({ swear_words: [], filler: false }, child.agent)
  expect(delegated.isError).toBe(true)
  expect(JSON.stringify(delegated)).toContain('delegated')
  const cancelled = new AbortController()
  cancelled.abort(new Error('cancelled profile change'))
  expect((await call({ swear_words: [], self_mock: false }, first, cancelled.signal)).isError).toBe(true)
  lifetime.abort(new Error('companion disposed'))
  expect((await call({ swear_words: [], filler: false })).isError).toBe(true)
  expect(await reopen()).toEqual(before)
  await child.dispose()
  expect((await call({ swear_words: [] }, child.agent)).isError).toBe(true)
  expect(await reopen()).toEqual(before)
})

it('limits a claimed growth-evolution ticket to append and requires separate owner input for edits and removals', async () => {
  const { ctx, adapter, first, path, reopen } = await fixture(16_384, false)
  const store = await CompanionStore.open(path)
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  let publications = 0
  registerCompanionTools(first.ctx, first, store, () => { publications++ }, lifetime.signal, bridge)
  const second = await createChatRootAgent(ctx, SessionId('profile-growth-b'), { provider: 'mock', model: 'mock' })
  registerCompanionTools(second.ctx, second, store, () => { publications++ }, lifetime.signal, bridge)
  const child = await ctx.agents.create({ sessionId: SessionId('profile-growth-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: first.session.id } })
  registerCompanionTools(child.agent.ctx, child.agent, store, () => {}, lifetime.signal, bridge)

  // Prior chat turn so the session already has user messages before growth evolution.
  first.followup(createUserMessage({ content: [{ type: 'text', text: '刚才我们一起把问题拆成了三步。' }], source: { kind: 'user', rpcId: 'chat-1' } }))
  await first.whenIdle()
  const baseline = await reopen()

  // Unclaimed growth ticket cannot be used by direct tool execution.
  const holdSpy = vi.spyOn(second, 'followup').mockImplementation((msg) =>{  second.inbox.append('next-turn', msg) })
  await bridge.enqueueGrowth(second, new AbortController().signal)
  const unclaimed = await executeSingleTool(ctx, {
    name: 'avenlo_companion_growth', callId: ToolCallId('unclaimed-growth'),
    arguments: { action: 'add', text: '不应写入的未领取特征' }, agent: second, signal: new AbortController().signal,
  })
  expect(unclaimed.isError).toBe(true)
  holdSpy.mockRestore()
  second.inbox.clear()

  // The exact claimed request can append without recomputing its source_seq.
  adapter.nextName = 'avenlo_companion_growth'
  adapter.nextArguments = { action: 'add', text: '拆解复杂任务时先列出简短步骤' }
  const receipt = await bridge.enqueueGrowth(first, new AbortController().signal)
  await first.whenIdle()
  const afterAdd = await reopen()
  const added = afterAdd.growth.find(item => item.text === '拆解复杂任务时先列出简短步骤')
  expect(added).toBeDefined()
  expect(added?.source).toContain(receipt.requestId)
  expect(publications).toBe(1)

  // Previous growth-evolution seq cannot be replayed in a later forged or style-trial turn.
  const prevGrowthEvent = first.session.snapshotEvents().findLast(
    event => event.type === 'user/message' && event.data.source.kind === 'avenlo-companion-generation',
  )!
  adapter.nextArguments = { action: 'edit', id: added!.id, text: '过期的票据不能复用', source_seq: prevGrowthEvent.seq }
  first.followup(createUserMessage({
    source: { kind: 'avenlo-companion-generation', requestId: 'legacy-trial', purpose: 'style-trial' },
    content: [{ type: 'text', text: '历史试说' }],
  }))
  await first.whenIdle()
  expect(first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  expect((await reopen()).growth.find(item => item.id === added!.id)?.text).toBe('拆解复杂任务时先列出简短步骤')

  // Forged growth-evolution message without bridge ticket is rejected.
  adapter.nextArguments = { action: 'add', text: '伪造来源不应通过' }
  first.followup(createUserMessage({
    source: { kind: 'avenlo-companion-generation', requestId: 'forged-ticket', purpose: 'growth-evolution' },
    content: [{ type: 'text', text: '伪造的成长演化指令' }],
  }))
  await first.whenIdle()
  expect(first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)

  // Fresh tickets enforce retention rules and do not authorize replacing or removing a saved trait.
  adapter.nextArguments = { action: 'add', text: '用户今天生病了' }
  await bridge.enqueueGrowth(first, new AbortController().signal)
  await first.whenIdle()
  expect(first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)

  adapter.nextArguments = { action: 'edit', id: added!.id, text: '拆解复杂任务时先给三步提纲', weight: 2 }
  await bridge.enqueueGrowth(first, new AbortController().signal)
  await first.whenIdle()
  expect(first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  expect((await reopen()).growth.find(item => item.id === added!.id)).toMatchObject({
    text: '拆解复杂任务时先列出简短步骤', weight: 1,
  })

  adapter.nextArguments = { action: 'remove', id: added!.id }
  await bridge.enqueueGrowth(first, new AbortController().signal)
  await first.whenIdle()
  expect(first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
  expect((await reopen()).growth).toEqual(afterAdd.growth)

  expect(baseline.growth.some(item => item.id === added!.id)).toBe(false)

  // Subagent is always rejected.
  const subagentAttempt = await executeSingleTool(ctx, {
    name: 'avenlo_companion_growth', callId: ToolCallId('subagent-growth'),
    arguments: { action: 'add', text: '子代理禁止修改' }, agent: child.agent, signal: new AbortController().signal,
  })
  expect(subagentAttempt.isError).toBe(true)
  expect(JSON.stringify(subagentAttempt)).toContain('delegated')

  await child.dispose()
  bridge.dispose()
})

it('accepts a complete voice-final source for companion growth and rejects incomplete voice sources', async () => {
  const h = await fixture()
  const before = await h.reopen()
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'add', text: '说话时习惯先回应重点' }
  h.first.followup(createUserMessage({
    content: [{ type: 'text', text: '以后说话先说重点' }],
    source: { kind: 'user', form: 'voice-final', callToken: 'voice-call-1', transcriptId: 'tx-1' },
  }))
  await h.first.whenIdle()
  expect(h.first.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).not.toBe(true)
  expect((await h.reopen()).growth.map(row => row.text)).toEqual([...before.growth.map(row => row.text), '说话时习惯先回应重点'])

  for (const invalidSource of [
    { kind: 'user', form: 'voice-final', transcriptId: 'tx-missing-call' },
    { kind: 'user', form: 'voice-final', callToken: '', transcriptId: 'tx-empty-call' },
    { kind: 'user', form: 'voice-final', callToken: 'voice-call-2' },
    { kind: 'user', form: 'voice-final', callToken: 'voice-call-2', transcriptId: '' },
    { kind: 'user', form: 'voice-final', callToken: 'voice-call-2', transcriptId: 'tx-2', extra: 'nope' },
    { kind: 'user', form: 'voice-final', callToken: 'voice-call-2', transcriptId: 'tx-2', principal: 'owner' },
  ]) {
    const seqBefore = h.first.session.seq
    h.adapter.nextName = 'avenlo_companion_growth'
    h.adapter.nextArguments = { action: 'add', text: '不允许的语音来源特征' }
    h.first.followup(createUserMessage({
      content: [{ type: 'text', text: '记住这条不完整语音设定' }],
      source: invalidSource as never,
    }))
    await h.first.whenIdle()
    const toolResult = h.first.session.snapshotEvents()
      .filter(event => event.seq > seqBefore && event.type === 'tool/result')
      .at(-1)
    expect(toolResult?.type === 'tool/result' && toolResult.data.message.isError, JSON.stringify(invalidSource)).toBe(true)
  }
  expect((await h.reopen()).growth.some(row => row.text === '不允许的语音来源特征')).toBe(false)
})

it('skips companion tools on subagents, mounts avenlo_companion_todo synchronously on Turn 1, and seamlessly switches to avenloPetTodos once provided', async () => {
  const h = await fixture()
  const child = await h.ctx.agents.create({
    sessionId: SessionId('profile-host-child'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { origin: 'subagent', parentSession: h.first.session.id },
  })
  try {
    expect(h.ctx.tools.get('avenlo_companion_growth', h.first)).toBeDefined()
    expect(h.ctx.tools.get('avenlo_companion_growth', child.agent)).toBeUndefined()
    expect(h.ctx.tools.get('avenlo_companion_get', child.agent)).toBeUndefined()

    // Synchronously mounted on root agent BEFORE avenloPetTodos exists (zero post-Turn-1 tool insertion).
    const todoBefore = h.ctx.tools.get('avenlo_companion_todo', h.first)
    expect(todoBefore).toBeDefined()
    expect(h.ctx.tools.get('avenlo_companion_todo', child.agent)).toBeUndefined()

    // Turn 1 tool prefix already includes avenlo_companion_todo and works via direct SQLite fallback.
    h.first.followup(createUserMessage({ content: [{ type: 'text', text: '打个招呼' }], source: { kind: 'user', rpcId: 'todo-sync-turn1' } }))
    await h.first.whenIdle()
    const turn1Tools = h.adapter.requests[0]?.tools?.map(tool => tool.name) ?? []
    expect(turn1Tools).toContain('avenlo_companion_todo')

    const signal = new AbortController().signal
    const addedBeforeMount = await executeSingleTool(h.ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'add', text: 'SQLite回退待办' },
      agent: h.first,
      callId: ToolCallId('todo-sync-add-1'),
      signal,
    })
    expect(addedBeforeMount.isError).toBe(false)
    expect(JSON.parse((addedBeforeMount.value as { result: string }).result)).toMatchObject({ text: 'SQLite回退待办', done: false })

    // Mounting avenloPetTodos later does NOT re-register tools and execute seamlessly delegates to the live service.
    const liveList = vi.fn(async () => [{
      id: 'pet-todo-live-1', text: '桌宠在线待办', dueAt: null, done: false, createdAt: 100, updatedAt: 100,
    }])
    h.ctx.reflect.provide('avenloPetTodos', {
      list: liveList,
      create: vi.fn(async () => ({ id: 'pet-todo-live-2', text: 'x', dueAt: null, done: false, createdAt: 101, updatedAt: 101 })),
      update: vi.fn(async () => ({ id: 'pet-todo-live-1', text: 'x', dueAt: null, done: true, createdAt: 100, updatedAt: 102 })),
      remove: vi.fn(async () => 1),
    })
    expect(h.ctx.tools.get('avenlo_companion_todo', h.first)).toBe(todoBefore)
    expect(h.ctx.tools.get('avenlo_companion_todo', child.agent)).toBeUndefined()

    const listedAfterMount = await executeSingleTool(h.ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'list' },
      agent: h.first,
      callId: ToolCallId('todo-sync-list-2'),
      signal,
    })
    expect(listedAfterMount.isError).toBe(false)
    expect(liveList).toHaveBeenCalledTimes(1)
    expect(JSON.parse((listedAfterMount.value as { result: string }).result)).toMatchObject([
      { id: 'pet-todo-live-1', text: '桌宠在线待办' },
    ])

    // Turn 2 tool prefix remains byte-for-byte identical to Turn 1 (KV-Cache stable).
    h.first.followup(createUserMessage({ content: [{ type: 'text', text: '继续聊' }], source: { kind: 'user', rpcId: 'todo-sync-turn2' } }))
    await h.first.whenIdle()
    expect(h.adapter.requests[1]?.tools?.map(tool => tool.name)).toEqual(turn1Tools)
  } finally {
    await child.dispose()
  }
})

it('accepts verified avenlo-pet input for companion growth while rejecting unverified pet messages', async () => {
  const h = await fixture()
  const verifiedPet = new Map<string, string>()
  h.ctx.reflect.provide('avenloPetPresence', {
    verifiedPetTextForMessage: (sid: string, msgId: string) => verifiedPet.get(`${sid}:${msgId}`),
    isVerifiedPetMessage: (sid: string, msgId: string) => verifiedPet.has(`${sid}:${msgId}`),
  })

  // 1. Unverified avenlo-pet message must be rejected.
  const seqBefore = h.first.session.seq
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'add', text: '未核验桌宠特征' }
  h.first.followup(createUserMessage({
    content: [{ type: 'text', text: '以后多用比喻' }],
    source: { kind: 'avenlo-pet', sessionId: h.first.session.id, requestId: 'pet-unverified' } as never,
  }))
  await h.first.whenIdle()
  const unverifiedRes = h.first.session.snapshotEvents().filter(e => e.seq > seqBefore && e.type === 'tool/result').at(-1)
  expect(unverifiedRes?.type === 'tool/result' && unverifiedRes.data.message.isError).toBe(true)

  // 2. Verified avenlo-pet message succeeds and enforces checkRetentionConsent against verified text.
  const petDenyMsg = createUserMessage({
    content: [{ type: 'text', text: '[pet wrapper]' }],
    source: { kind: 'avenlo-pet', sessionId: h.first.session.id, requestId: 'pet-deny' } as never,
  })
  verifiedPet.set(`${h.first.session.id}:${petDenyMsg.id}`, '别保存这个特征')
  const seqDeny = h.first.session.seq
  h.adapter.nextName = 'avenlo_companion_growth'
  h.adapter.nextArguments = { action: 'add', text: '不能保存的桌宠特征' }
  h.first.followup(petDenyMsg)
  await h.first.whenIdle()
  const denyRes = h.first.session.snapshotEvents().filter(e => e.seq > seqDeny && e.type === 'tool/result').at(-1)
  expect(denyRes?.type === 'tool/result' && denyRes.data.message.isError).toBe(true)

  const hAllow = await fixture()
  const verifiedAllow = new Map<string, string>()
  hAllow.ctx.reflect.provide('avenloPetPresence', {
    verifiedPetTextForMessage: (sid: string, msgId: string) => verifiedAllow.get(`${sid}:${msgId}`),
    isVerifiedPetMessage: (sid: string, msgId: string) => verifiedAllow.has(`${sid}:${msgId}`),
  })
  const petAllowMsg = createUserMessage({
    content: [{ type: 'text', text: '[pet wrapper]' }],
    source: { kind: 'avenlo-pet', sessionId: hAllow.first.session.id, requestId: 'pet-allow' } as never,
  })
  verifiedAllow.set(`${hAllow.first.session.id}:${petAllowMsg.id}`, '请记住以后多用温柔一点的语气')
  const seqAllow = hAllow.first.session.seq
  hAllow.adapter.nextName = 'avenlo_companion_growth'
  hAllow.adapter.nextArguments = { action: 'add', text: '表达更温柔体贴' }
  hAllow.first.followup(petAllowMsg)
  await hAllow.first.whenIdle()
  const allowRes = hAllow.first.session.snapshotEvents().filter(e => e.seq > seqAllow && e.type === 'tool/result').at(-1)
  expect(allowRes?.type === 'tool/result' && !allowRes.data.message.isError).toBe(true)
  expect((await hAllow.reopen()).growth.some(row => row.text === '表达更温柔体贴')).toBe(true)
})
