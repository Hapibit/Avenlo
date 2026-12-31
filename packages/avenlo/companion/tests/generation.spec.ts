import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AttentionArbiter } from '../src/attention-arbiter.ts'
import { CompanionGenerationBridge, isAgentModelAvailable } from '../src/generation.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import type { LifeCommand } from '../src/life.ts'
import type { CompanionGenerationKind } from '../src/types.ts'

const cleanup: (() => Promise<void>)[] = []
const signal = () => new AbortController().signal
const item = { start: '00:00', end: '24:00', activity: '读书', location: '家', detail: '', with: '' }
const plan = (date: string): LifeCommand => ({ kind: 'dayplan', date, title: '计划', mood: '', items: [item] })

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

class FakeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  onRequest: (() => void) | undefined
  wait: Promise<void> | undefined
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    this.onRequest?.()
    if (this.wait !== undefined) await this.wait
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '测试响应' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-generation-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-generation-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
  const adapter = new FakeAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const a = await loop.create(SessionId('generation-root-a'), { provider: 'mock', model: 'mock' })
  const b = await loop.create(SessionId('generation-root-b'), { provider: 'mock', model: 'mock' })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  const unregister = ctx.systemPrompt.context({ name: 'avenlo-companion:task', order: 240, required: true, interpolate: false,
    text: context => context.agent === undefined ? '' : bridge.renderContext(context.agent, context.signal ?? lifetime.signal) })
  cleanup.push(async () => { unregister(); bridge.dispose() })
  return { store, ctx, adapter, loop, a, b, bridge, lifetime }
}

function holdInbox(agent: Agent): void {
  vi.spyOn(agent, 'followup').mockImplementation((message) =>{  agent.inbox.append('next-turn', message) })
}

it('queues a growth evolution request in the clicked root Session without granting a write', async () => {
  const h = await fixture()
  const receipt = await h.bridge.enqueueGrowth(h.a, signal())
  const id: unknown = expect.any(String)
  expect(receipt).toEqual({ queued: true, requestId: id })
  const event = h.a.session.snapshotEvents().find(event => event.type === 'agent/inbox/spliced')
  if (event?.type !== 'agent/inbox/spliced') throw new Error('missing inbox event')
  expect(event.data.inserted).toHaveLength(1)
  const sent = event.data.inserted[0]!
  expect(sent.role).toBe('user')
  expect(sent.source).toMatchObject({ kind: 'avenlo-companion-generation', requestId: receipt.requestId, purpose: 'growth-evolution' })
  expect(sent.source.kind).not.toBe('user')
  const text = sent.content.map(part => part.type === 'text' ? part.text : '').join('')
  expect(text).toContain('avenlo_companion_growth')
  expect(text).toContain('最多 3 条')
  expect(text).toContain('不写事实记忆')
  expect(text).toContain('没有值得追加的变化')
  expect(h.b.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '越权' }, signal(), 1)).toThrow()
})

it('keeps a claimed growth evolution out of the life generation context', async () => {
  const h = await fixture()
  let release = () => {}, started = () => {}
  const ready = new Promise<void>((resolve) => { started = resolve })
  h.adapter.wait = new Promise<void>((resolve) => { release = resolve })
  h.adapter.onRequest = started
  cleanup.push(async () => { release(); await h.a.whenIdle() })
  await h.bridge.enqueueGrowth(h.a, signal())
  await ready
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
  release()
  await h.a.whenIdle()
})

it('validates a claimed growth evolution ticket only for its live root Agent and active turn', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const now = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const receipt = await h.bridge.enqueueGrowth(h.a, signal())
  const message = h.a.inbox.nextTurn.at(-1)!
  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), 1) }).toThrow()
  const trialMessage = createUserMessage({
    source: { kind: 'avenlo-companion-generation', requestId: 'legacy-trial', purpose: 'style-trial' },
    content: [{ type: 'text', text: '历史试说' }],
  })
  h.a.inbox.append('next-turn', trialMessage)
  const diary = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  const diaryMessage = h.a.inbox.nextTurn.at(-1)!
  h.loop.claim(h.a, 'next-turn', 1)

  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), undefined) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), 2) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, 'forged-message-id', signal(), 1) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, 'forged-request-id', message.id, signal(), 1) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, trialMessage.source.requestId, trialMessage.id, signal(), 1) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, diary.requestId, diaryMessage.id, signal(), 1) }).toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.b, receipt.requestId, message.id, signal(), 1) }).toThrow()
  const child = await h.ctx.agents.create({ sessionId: SessionId('growth-auth-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
  expect(() =>{  h.bridge.authorizeGrowth(child.agent, receipt.requestId, message.id, signal(), 1) }).toThrow()
  await child.dispose()

  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), 1) }).not.toThrow()
  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), 1) }).not.toThrow()

  clock.mockReturnValue(now + 16 * 60_000)
  expect(() =>{  h.bridge.authorizeGrowth(h.a, receipt.requestId, message.id, signal(), 1) }).toThrow()
})

it('rejects growth evolution for a child or canceled admission', async () => {
  const h = await fixture()
  const child = await h.ctx.agents.create({ sessionId: SessionId('growth-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
  await expect(h.bridge.enqueueGrowth(child.agent, signal())).rejects.toThrow()
  await child.dispose()
  const canceled = new AbortController(); canceled.abort()
  await expect(h.bridge.enqueueGrowth(h.a, canceled.signal)).rejects.toThrow()
})

it('records the explicit click in the same Session and only acknowledges enqueueing', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2026-11-12', text: '测试用户敏感事实不应拼进指令' }, { human: true }, signal())
  await h.store.updateBody({ note: '生成时的模拟身体说明' }, signal())
  const before = h.store.lifeOverview('2026-11-14').today
  const receipt = await h.bridge.enqueue(h.a, 'tomorrow', '2026-11-14', signal())
  const id: unknown = expect.any(String)
  expect(receipt).toEqual({ queued: true, requestId: id })
  expect(receipt.requestId.length).toBeGreaterThanOrEqual(20)
  const event = h.a.session.snapshotEvents().find(event => event.type === 'agent/inbox/spliced')
  if (event?.type !== 'agent/inbox/spliced') throw new Error('missing inbox event')
  expect(event.data.inserted).toHaveLength(1)
  const sent = event.data.inserted[0]!
  expect(sent.role).toBe('user')
  expect(sent.source).toMatchObject({ kind: 'avenlo-companion-generation', requestId: receipt.requestId, purpose: 'generation' })
  expect(sent.source.kind).not.toBe('user')
  const text = sent.content.map(part => part.type === 'text' ? part.text : '').join('')
  expect(text).toContain('2026-11-14')
  expect(text).not.toContain('avenlo_companion_life')
  expect(text).not.toContain('request_id')
  expect(text).not.toContain(receipt.requestId)
  expect(text).not.toContain('测试用户敏感事实不应拼进指令')
  expect(h.store.lifeOverview('2026-11-14').today).toEqual(before)
  await h.a.whenIdle()
  expect(h.adapter.requests).toHaveLength(1)
  expect(h.adapter.requests[0]?.sessionId).toBe(h.a.session.id)
  const runtime = h.adapter.requests[0]?.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  const context = runtime?.content.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
  expect(context).toContain(receipt.requestId)
  expect(context).toContain('avenlo_companion_life')
  expect(context).toMatch(/action[^\n]*write/)
  expect(context).toMatch(/command[^\n]*kind[^\n]*dayplan/)
  expect(context).toContain('request_id')
  expect(context).toContain('2026-11-14')
  expect(context).toContain('生成时的模拟身体说明')
  expect(text).not.toContain('生成时的模拟身体说明')
  expect(h.b.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  expect(h.store.lifeOverview('2026-11-14').today).toEqual(before)
})

it('keeps the clicked prompt model-visible as a user-role message that is not an owner source', async () => {
  const h = await fixture()
  const receipt = await h.bridge.enqueue(h.a, 'dayplan', '2026-11-14', signal())
  await h.a.whenIdle()
  const request = h.adapter.requests[0]!
  const sent = request.messages.find(message => message.role === 'user' && message.source?.kind === 'avenlo-companion-generation')
  if (sent === undefined || sent.source === undefined) throw new Error('missing generated user-role message')
  expect(sent.source).toMatchObject({ requestId: receipt.requestId, purpose: 'generation' })
  expect(sent.source.kind).not.toBe('user')
})

it('grants each clicked target once, and returns its exact prior value for locked comparison', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const cases: { kind: CompanionGenerationKind; command: LifeCommand; expected: object }[] = [
    { kind: 'diary', command: { kind: 'diary', date: '2026-11-13', text: '记录' }, expected: { kind: 'diary', date: '2026-11-13', entries: [] } },
    { kind: 'daily', command: { kind: 'review', period: 'daily', date: '2026-11-13', text: '复盘' }, expected: { kind: 'review', period: 'daily', key: '2026-11-13', value: null } },
    { kind: 'weekly', command: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '复盘' }, expected: { kind: 'review', period: 'weekly', key: '2026-W46', value: null } },
    { kind: 'monthly', command: { kind: 'review', period: 'monthly', date: '2026-11-13', text: '复盘' }, expected: { kind: 'review', period: 'monthly', key: '2026-11', value: null } },
    { kind: 'dayplan', command: plan('2026-11-13'), expected: { kind: 'dayplan', date: '2026-11-13', value: null } },
    { kind: 'tomorrow', command: plan('2026-11-13'), expected: { kind: 'dayplan', date: '2026-11-13', value: null } },
    { kind: 'schedule', command: { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '作息' }, expected: { kind: 'schedule', value: h.store.lifeOverview('2026-11-13').schedule } },
  ]
  for (const test of cases) {
    const receipt = await h.bridge.enqueue(h.a, test.kind, '2026-11-13', signal())
    h.loop.claim(h.a, 'next-turn', 1)
    expect(h.bridge.authorize(h.a, receipt.requestId, test.command, signal(), 1)).toEqual({
      approvedOverwrite: true, expected: test.expected,
    })
    expect(() => h.bridge.authorize(h.a, receipt.requestId, test.command, signal(), 1)).toThrow()
  }
})

it('describes the actual tool schema and target for every requested product', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const cases: { kind: CompanionGenerationKind; command: LifeCommand; commandKind: string; period?: string }[] = [
    { kind: 'diary', command: { kind: 'diary', date: '2026-11-13', text: '记录' }, commandKind: 'diary' },
    { kind: 'daily', command: { kind: 'review', period: 'daily', date: '2026-11-13', text: '记录' }, commandKind: 'review', period: 'daily' },
    { kind: 'weekly', command: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '记录' }, commandKind: 'review', period: 'weekly' },
    { kind: 'monthly', command: { kind: 'review', period: 'monthly', date: '2026-11-13', text: '记录' }, commandKind: 'review', period: 'monthly' },
    { kind: 'dayplan', command: plan('2026-11-13'), commandKind: 'dayplan' },
    { kind: 'tomorrow', command: plan('2026-11-13'), commandKind: 'dayplan' },
    { kind: 'schedule', command: { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '' }, commandKind: 'schedule' },
  ]
  for (const test of cases) {
    const receipt = await h.bridge.enqueue(h.a, test.kind, '2026-11-13', signal())
    const message = h.a.inbox.nextTurn.at(-1)!
    const text = message.content.map(part => part.type === 'text' ? part.text : '').join('')
    expect(text).toContain('2026-11-13')
    expect(text).not.toContain('request_id')
    h.loop.claim(h.a, 'next-turn', 1)
    const context = h.bridge.renderContext(h.a, signal())
    expect(context).toContain('action 为 write')
    expect(context).toContain(`request_id 为 ${receipt.requestId}`)
    expect(context).toContain(`command 对象的 kind 为 ${test.commandKind}`)
    if (test.period !== undefined) expect(context).toContain(`command.period 为 ${test.period}`)
    if (test.kind !== 'schedule') expect(context).toContain('command.date 为 2026-11-13')
    h.bridge.authorize(h.a, receipt.requestId, test.command, signal(), 1)
  }
})

it('rejects another root, a child, a different date, operation or period without accepting forged approval', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const receipt = await h.bridge.enqueue(h.a, 'weekly', '2026-11-13', signal())
  h.loop.claim(h.a, 'next-turn', 1)
  const weekly: LifeCommand = { kind: 'review', period: 'weekly', date: '2026-11-13', text: '复盘' }
  expect(() => h.bridge.authorize(h.b, receipt.requestId, weekly, signal(), 1)).toThrow()
  const child = await h.ctx.agents.create({ sessionId: SessionId('generation-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
  expect(() => h.bridge.authorize(child.agent, receipt.requestId, weekly, signal(), 1)).toThrow()
  await expect(h.bridge.enqueue(child.agent, 'weekly', '2026-11-13', signal())).rejects.toThrow()
  await child.dispose()
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { ...weekly, date: '2026-11-12' }, signal(), 1)).toThrow()
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { ...weekly, period: 'monthly' }, signal(), 1)).toThrow()
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'settings', settings: { diaryEnabled: false } }, signal(), 1)).toThrow()
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '越权' }, signal(), 1)).toThrow()
  expect(() => h.bridge.authorize(h.a, 'invented-token', weekly, signal(), 1)).toThrow()
  expect(h.bridge.authorize(h.a, receipt.requestId, weekly, signal(), 1).approvedOverwrite).toBe(true)
})

it('rejects every changed target before issuing overwrite approval', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const cases: { kind: CompanionGenerationKind; model: LifeCommand; edit: LifeCommand }[] = [
    { kind: 'diary', model: { kind: 'diary', date: '2026-11-13', text: '生成' }, edit: { kind: 'diary', date: '2026-11-13', text: '主人添加' } },
    { kind: 'daily', model: { kind: 'review', period: 'daily', date: '2026-11-13', text: '生成' }, edit: { kind: 'review', period: 'daily', date: '2026-11-13', text: '主人编辑' } },
    { kind: 'weekly', model: { kind: 'review', period: 'weekly', date: '2026-11-13', text: '生成' }, edit: { kind: 'review', period: 'weekly', date: '2026-11-14', text: '主人编辑同一周' } },
    { kind: 'monthly', model: { kind: 'review', period: 'monthly', date: '2026-11-13', text: '生成' }, edit: { kind: 'review', period: 'monthly', date: '2026-11-14', text: '主人编辑同一月' } },
    { kind: 'dayplan', model: plan('2026-11-13'), edit: { kind: 'dayplan', date: '2026-11-13', title: '主人编辑', mood: '', items: [item] } },
    { kind: 'schedule', model: { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '生成' }, edit: { kind: 'schedule', wakeHour: 9, sleepHour: 23, note: '主人编辑' } },
  ]
  for (const test of cases) {
    const receipt = await h.bridge.enqueue(h.a, test.kind, '2026-11-13', signal())
    h.loop.claim(h.a, 'next-turn', 1)
    await h.store.applyLife(test.edit, { human: true }, signal())
    expect(() => h.bridge.authorize(h.a, receipt.requestId, test.model, signal(), 1)).toThrow()
  }
})

it('rejects duplicate targets across roots and caps all outstanding requests', async () => {
  const h = await fixture()
  vi.spyOn(h.a, 'followup').mockImplementation(() => {})
  vi.spyOn(h.b, 'followup').mockImplementation(() => {})
  await h.bridge.enqueue(h.a, 'dayplan', '2026-01-01', signal())
  await expect(h.bridge.enqueue(h.b, 'tomorrow', '2026-01-01', signal())).rejects.toThrow()
  for (let day = 2; day <= 31; day++) await h.bridge.enqueue(h.a, 'dayplan', `2026-01-${String(day).padStart(2, '0')}`, signal())
  await h.bridge.enqueue(h.a, 'dayplan', '2026-02-01', signal())
  await expect(h.bridge.enqueue(h.a, 'dayplan', '2026-02-02', signal())).rejects.toThrow()
})

it('expires authorizations and rejects invalid dates, unknown kinds and canceled admissions', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const now = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  h.loop.claim(h.a, 'next-turn', 1)
  clock.mockReturnValue(now + 31 * 60_000)
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '过期' }, signal(), 1)).toThrow()
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).resolves.toMatchObject({ queued: true })
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-02-29', signal())).rejects.toThrow()
  await expect(h.bridge.enqueue(h.a, 'diary', '../2026-11-13', signal())).rejects.toThrow()
  await expect(h.bridge.enqueue(h.a, 'unknown' as CompanionGenerationKind, '2026-11-13', signal())).rejects.toThrow()
  const canceled = new AbortController(); canceled.abort()
  await expect(h.bridge.enqueue(h.a, 'schedule', '2026-11-13', canceled.signal)).rejects.toThrow()
})

it('bounds retained consumed and expired tasks until their inbox or turn is cleared', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  for (let day = 1; day <= 32; day++) {
    const date = day <= 31 ? `2026-01-${String(day).padStart(2, '0')}` : '2026-02-01'
    const receipt = await h.bridge.enqueue(h.a, 'dayplan', date, signal())
    h.loop.claim(h.a, 'next-turn', 1)
    h.bridge.authorize(h.a, receipt.requestId, plan(date), signal(), 1)
  }
  await expect(h.bridge.enqueueGrowth(h.a, signal())).rejects.toThrow(/已满/u)
  h.lifetime.abort()
  expect(h.bridge.renderContext(h.a, signal())).toBe('')

  const queued = await fixture()
  holdInbox(queued.a)
  for (let day = 1; day <= 32; day++) {
    const date = day <= 31 ? `2026-01-${String(day).padStart(2, '0')}` : '2026-02-01'
    await queued.bridge.enqueue(queued.a, 'dayplan', date, signal())
  }
  clock.mockReturnValue(now + 15 * 60_000)
  await expect(queued.bridge.enqueueGrowth(queued.a, signal())).rejects.toThrow(/已满/u)
  queued.a.inbox.clear()
  await expect(queued.bridge.enqueueGrowth(queued.a, signal())).resolves.toMatchObject({ queued: true })
})

it('keeps a later queued authorization through another turn and grants it only during its own turn', async () => {
  const h = await fixture()
  let firstStarted = () => {}, secondStarted = () => {}, releaseFirst = () => {}, releaseSecond = () => {}
  const firstReady = new Promise<void>((resolve) => { firstStarted = resolve })
  const secondReady = new Promise<void>((resolve) => { secondStarted = resolve })
  const firstWait = new Promise<void>((resolve) => { releaseFirst = resolve })
  const secondWait = new Promise<void>((resolve) => { releaseSecond = resolve })
  cleanup.push(async () => { releaseFirst(); releaseSecond() })
  h.adapter.onRequest = firstStarted; h.adapter.wait = firstWait
  try {
    const first = await h.bridge.enqueue(h.a, 'diary', '2026-11-12', signal())
    await firstReady
    const second = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
    const secondCommand: LifeCommand = { kind: 'diary', date: '2026-11-13', text: '第二回合' }
    expect(() => h.bridge.authorize(h.a, second.requestId, secondCommand, signal(), 1)).toThrow()
    h.adapter.onRequest = secondStarted; h.adapter.wait = secondWait
    releaseFirst(); await secondReady
    const turn = h.a.session.snapshotEvents().findLast(event => event.type === 'turn/start')
    if (turn?.type !== 'turn/start') throw new Error('missing current turn')
    expect(turn.data.turn).toBe(2)
    expect(() => h.bridge.authorize(h.a, first.requestId, { kind: 'diary', date: '2026-11-12', text: '已结束' }, signal(), 1)).toThrow()
    expect(() => h.bridge.authorize(h.a, second.requestId, secondCommand, signal(), 1)).toThrow()
    expect(h.bridge.authorize(h.a, second.requestId, secondCommand, signal(), turn.data.turn).approvedOverwrite).toBe(true)
  } finally {
    releaseFirst(); releaseSecond(); await h.a.whenIdle()
  }
})

it.each([undefined, 2])('rejects observed turn %s without consuming the authorization', async (observedTurn) => {
  const h = await fixture()
  holdInbox(h.a)
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  const command: LifeCommand = { kind: 'diary', date: '2026-11-13', text: '正文' }
  h.loop.claim(h.a, 'next-turn', 1)
  expect(() => h.bridge.authorize(h.a, receipt.requestId, command, signal(), observedTurn)).toThrow()
  expect(h.bridge.authorize(h.a, receipt.requestId, command, signal(), 1).approvedOverwrite).toBe(true)
})

it('rejects a legacy four-argument call without consuming the authorization', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  const command: LifeCommand = { kind: 'diary', date: '2026-11-13', text: '正文' }
  h.loop.claim(h.a, 'next-turn', 1)
  expect(() => { Reflect.apply(h.bridge.authorize.bind(h.bridge), undefined, [h.a, receipt.requestId, command, signal()]) }).toThrow()
  expect(h.bridge.authorize(h.a, receipt.requestId, command, signal(), 1).approvedOverwrite).toBe(true)
})

it('does not cancel the Agent after admission and clears failed or disposed authorizations', async () => {
  const h = await fixture()
  const followup = vi.spyOn(h.a, 'followup').mockImplementationOnce(() => { throw new Error('admission failed') }).mockImplementation((message) =>{  h.a.inbox.append('next-turn', message) })
  const cancel = vi.spyOn(h.a, 'cancel')
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).rejects.toThrow('admission failed')
  const controller = new AbortController()
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', controller.signal)
  controller.abort()
  h.loop.claim(h.a, 'next-turn', 1)
  expect(cancel).not.toHaveBeenCalled()
  expect(h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '继续' }, signal(), 1).approvedOverwrite).toBe(true)
  const second = await h.bridge.enqueue(h.a, 'diary', '2026-11-14', signal())
  h.lifetime.abort()
  expect(() => h.bridge.authorize(h.a, second.requestId, { kind: 'diary', date: '2026-11-14', text: '卸载后' }, signal(), 1)).toThrow()
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-11-15', signal())).rejects.toThrow()
  expect(followup).toHaveBeenCalledTimes(3)
})

it('does not grant the token until the clicked message is claimed by its own Session', async () => {
  const h = await fixture()
  holdInbox(h.a)
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  const command: LifeCommand = { kind: 'diary', date: '2026-11-13', text: '正文' }
  expect(() => h.bridge.authorize(h.a, receipt.requestId, command, signal(), 1)).toThrow()
  h.loop.claim(h.a, 'next-turn', 1)
  expect(h.bridge.authorize(h.a, receipt.requestId, command, signal(), 1).approvedOverwrite).toBe(true)
})

it('expires the unused click when its own turn ends without calling the tool', async () => {
  const h = await fixture()
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  await h.a.whenIdle()
  expect(h.adapter.requests).toHaveLength(1)
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '迟到的工具调用' }, signal(), 1)).toThrow()
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).resolves.toMatchObject({ queued: true })
  await h.a.whenIdle()
})

it('clears a clicked request discarded from the Inbox without canceling any other Session', async () => {
  const h = await fixture()
  let release = () => {}
  let started = () => {}
  h.adapter.wait = new Promise((resolve) => { release = resolve })
  const ready = new Promise<void>((resolve) => { started = resolve })
  h.adapter.onRequest = started
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '占用同一会话' }] }))
  await ready
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  h.a.cancel({ kind: 'user' })
  release()
  await h.a.whenIdle()
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '被丢弃的请求' }, signal(), 1)).toThrow()
  expect(h.b.status).toBe('idle')
})

it('filters dirty dayplan/schedule fragments, clips mood to 40 chars, splits cross-midnight blocks, and stamps autonomous source', async () => {
  const h = await fixture()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  let replyPayload = ''
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation(async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: replyPayload }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }) as never)

  replyPayload = JSON.stringify({
    title: '边界校准测试',
    mood: '一'.repeat(55),
    dayType: '工作日',
    hint: '验证脏段过滤与心情截断',
    items: [
      { start: '25:00', end: '26:00', activity: '非法越界小时' },
      { start: '14:00', end: '12:00', activity: '结束早于开始' },
      { start: 'bad', end: '10:00', activity: '格式错误' },
      { start: '09:00', end: '12:00', activity: '专注编码', location: '书桌', detail: '', with: '' },
      { start: '12:00', end: '24:00', activity: '午后松弛', location: '虚拟小屋', detail: '', with: '' },
    ],
  })
  await h.bridge.generateSilently('dayplan', '2026-11-13', signal())
  const dayplan = h.store.lifeOverview('2026-11-13').today
  expect(dayplan).toBeTruthy()
  expect(Array.from(dayplan!.mood)).toHaveLength(40)
  expect(dayplan!.source).toBe('autonomous')
  expect(dayplan!.visibility).toBe('companion-role')
  expect(dayplan!.items.some(entry => entry.activity === '专注编码')).toBe(true)
  expect(dayplan!.items.some(entry => entry.activity === '非法越界小时' || entry.activity === '结束早于开始')).toBe(false)

  replyPayload = JSON.stringify({
    wakeHour: 9,
    sleepHour: 1,
    note: '跨零点拆分测试',
    blocks: [
      { start: -1, end: 2, text: '负值起止' },
      { start: 24, end: 26, text: '起点越界' },
      { start: 10, end: 9, text: '倒挂时段' },
      { start: 22, end: 25, text: '深夜阅读' },
    ],
  })
  await h.bridge.generateSilently('schedule', '2026-11-13', signal())
  const schedule = h.store.lifeOverview('2026-11-13').schedule
  expect(schedule.source).toBe('autonomous')
  expect(schedule.visibility).toBe('companion-role')
  expect(schedule.blocks).toEqual([
    { start: 0, end: 1, text: '深夜阅读' },
    { start: 22, end: 24, text: '深夜阅读' },
  ])
})

it('rejects prepareCall stream finish error, aborted, and max-tokens without committing partial JSON', async () => {
  const h = await fixture()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  let nextFinish: { kind: string; failure?: { code?: string; message?: string } } = {
    kind: 'error',
    failure: { code: 'MISSING_CREDENTIAL', message: 'API key missing' },
  }
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation(async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: '{"text":"看似完整但已失败","moodLabel":"平静"}' }
      yield { type: 'finish', reason: nextFinish }
    },
  }) as never)

  const credErr = await h.bridge.generateSilently('diary', '2026-11-13', signal()).catch((err: unknown) => err)
  expect(credErr).toBeInstanceOf(Error)
  expect(credErr instanceof Error ? credErr.message : '').toContain('API key missing')
  expect(typeof credErr === 'object' && credErr !== null ? Reflect.get(credErr, 'code') : undefined).toBe('MISSING_CREDENTIAL')

  nextFinish = { kind: 'aborted', failure: { code: 'ABORTED', message: 'upstream aborted' } }
  await expect(h.bridge.generateSilently('diary', '2026-11-13', signal())).rejects.toThrow('upstream aborted')

  nextFinish = { kind: 'max-tokens' }
  await expect(h.bridge.generateSilently('diary', '2026-11-13', signal())).rejects.toThrow(/max-tokens|截断/u)

  expect(h.store.lifeOverview('2026-11-13').diary).toEqual([])
})

it('escalates maxTokens after max-tokens truncation, picks low reasoningEffort, injects today summary, and normalizes schedule', async () => {
  const h = await fixture()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'reasoning-model' }),
    }])
  }

  const seenBudgets: number[] = []
  const seenPrompts: string[] = []
  let callIndex = 0
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async (
    cfg: { provider: string; model: string; maxTokens?: number },
    _signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, modelInfo: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    seenBudgets.push(cfg.maxTokens ?? 0)
    const configured = configure
      ? configure(cfg, { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } })
      : cfg
    expect(Reflect.get(configured, 'reasoningEffort')).toBe('low')
    const idx = callIndex++
    return {
      config: configured,
      stream: async function* (input: { messages?: Array<{ content: Array<{ text?: string }> }> }) {
        const promptText = input.messages?.[0]?.content?.[0]?.text ?? ''
        seenPrompts.push(promptText)
        if (idx === 0) {
          yield { type: 'text-delta', index: 0, text: '{"title":"未完成' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        if (idx === 1) {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              title: '明天清新计划',
              mood: '轻快',
              dayType: '工作日',
              hint: '合理穿插休息',
              items: [
                { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室', detail: '安心睡觉', with: '' },
                { start: '08:00', end: '09:00', activity: '早餐与整理', location: '虚拟小屋', detail: '温水配早餐', with: '' },
                { start: '09:00', end: '23:00', activity: '学习与探索', location: '书桌', detail: '分阶段推进', with: '' },
                { start: '23:00', end: '24:00', activity: '夜间入睡', location: '卧室', detail: '按时休息', with: '' },
              ],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield {
          type: 'text-delta',
          index: 0,
          text: JSON.stringify({
            wakeHour: 8,
            sleepHour: 23,
            note: '规范作息测试',
            blocks: [
              { start: 12, end: 14, text: '午休' },
              { start: 8, end: 13, text: '早起与上午专注' },
            ],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  }) as never)

  await h.store.applyLife(
    {
      kind: 'dayplan',
      date: '2026-11-13',
      title: '今日专注日',
      mood: '平静',
      items: [{ start: '08:00', end: '23:00', activity: '专注写代码', location: '书桌', detail: '', with: '' }],
    },
    { human: true },
    signal(),
  )

  await h.bridge.generateSilently('tomorrow', '2026-11-14', signal())
  expect(seenBudgets).toEqual([2048, 3072])
  expect(seenPrompts[1]).toContain('今日专注日')
  expect(h.store.lifeOverview('2026-11-13').tomorrow?.title).toBe('明天清新计划')

  await h.bridge.generateSilently('schedule', '2026-11-13', signal())
  expect(seenBudgets[2]).toBe(1536)
  expect(h.store.lifeOverview('2026-11-13').schedule).toMatchObject({
    wakeHour: 8,
    sleepHour: 23,
    blocks: [
      { start: 8, end: 13, text: '早起与上午专注' },
      { start: 13, end: 14, text: '午休' },
    ],
  })
})

it('extracts first balanced JSON object with braces/escapes in strings, sizes maxOutputTokens by kind, avoids duplicate fallback on invalid JSON, and bounds hung calls with timeout', async () => {
  const h = await fixture()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }

  const seenMaxTokens: number[] = []
  const scriptedResponses: Array<
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'abort'; readonly controller: AbortController }
    | { readonly kind: 'hang' }
  > = [
    { kind: 'text', text: '{"text":"回退直连生成的日记内容","moodLabel":"安稳"} 附注：这里有额外花括号 {ignored}' },
    { kind: 'text', text: '{"text":"截断的未闭合' },
    { kind: 'text', text: '```json\n{"text":"今天写了 \\"} 花括号测试 } 也很顺利","moodLabel":"开心"}\n```\n说明：额外 {prose}' },
    { kind: 'text', text: JSON.stringify({ text: '本周复盘内容足够完整。' }) },
    {
      kind: 'text',
      text: JSON.stringify({
        title: '计划', mood: '平和', dayType: '周末', hint: '轻松',
        items: [{ start: '00:00', end: '24:00', activity: '休息', location: '虚拟小屋', detail: '', with: '' }],
      }),
    },
  ]
  let llmCallCount = 0
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async (opts: { maxTokens?: number }) => {
    if (opts.maxTokens !== undefined) seenMaxTokens.push(opts.maxTokens)
    const next = scriptedResponses.shift()
    return {
      config: {},
      stream: async function* () {
        llmCallCount += 1
        if (next?.kind === 'abort') {
          next.controller.abort(new Error('user aborted'))
          throw new Error('aborted during auxiliary call')
        }
        if (next?.kind === 'hang') {
          await new Promise<void>(() => {})
        }
        yield { type: 'text-delta' as const, index: 0, text: next?.kind === 'text' ? next.text : '' }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    }
  }) as never)

  // 1) Balanced JSON with trailing prose braces -> parsed cleanly
  await h.bridge.generateSilently('diary', '2026-11-13', signal(), { preferredAgent: h.a })
  expect(llmCallCount).toBe(1)
  expect(h.store.lifeOverview('2026-11-13').diary[0]?.text).toBe('回退直连生成的日记内容')

  // 2) Truncated/invalid JSON -> rejects cleanly without retry
  await expect(
    h.bridge.generateSilently('diary', '2026-11-14', signal(), { preferredAgent: h.a }),
  ).rejects.toThrow(/有效 JSON|JSON/u)
  expect(llmCallCount).toBe(2)

  // 3) Valid balanced JSON with string braces/escapes & code fence -> accepted directly
  await h.bridge.generateSilently('diary', '2026-11-15', signal(), { preferredAgent: h.a })
  expect(llmCallCount).toBe(3)
  expect(h.store.lifeOverview('2026-11-15').diary[0]?.text).toBe('今天写了 "} 花括号测试 } 也很顺利')

  // Verify converged stop-loss maxTokens budgets (diary=1536, weekly=1536, dayplan=2048)
  await h.bridge.generateSilently('weekly', '2026-11-15', signal(), { preferredAgent: h.a })
  await h.bridge.generateSilently('dayplan', '2026-11-15', signal(), { preferredAgent: h.a })
  expect(seenMaxTokens.slice(-3)).toEqual([1536, 1536, 2048])

  // 4) Aborted call rethrows without saving
  const abortController = new AbortController()
  scriptedResponses.push({ kind: 'abort', controller: abortController })
  await expect(
    h.bridge.generateSilently('diary', '2026-11-16', abortController.signal, { preferredAgent: h.a }),
  ).rejects.toThrow(/aborted/iu)

  // 5) Hung LLM stream aborts deterministically via AbortSignal.timeout
  scriptedResponses.push({ kind: 'hang' })
  await expect(
    h.bridge.generateSilently('diary', '2026-11-17', signal(), { preferredAgent: h.a, timeoutMs: 25 }),
  ).rejects.toThrow(/timeout|timed out|超时|aborted/iu)
})

it('passes kind-appropriate maxItems and windowDays horizons to avenloMemoryDigest.getPetDigest and degrades cleanly with legacy 1-arg services', async () => {
  const h = await fixture()
  const digestCalls: { now: number; options?: { maxItems?: number; windowDays?: number } }[] = []
  let getPetDigestImpl = (now: number, options?: { maxItems?: number; windowDays?: number }) => {
    digestCalls.push(options === undefined ? { now } : { now, options })
    return Array.from({ length: 15 }, (_, idx) => ({
      summary: `跨会话摘要条目-${idx + 1}`,
    }))
  }

  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
    Reflect.apply(provideFn, h.ctx, ['avenloMemoryDigest', {
      getPetDigest: (now: number, options?: { maxItems?: number; windowDays?: number }) =>
        getPetDigestImpl(now, options),
    }])
  }

  const seenPrompts: string[] = []
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async () => ({
    config: {},
    stream: async function* (input: { messages?: Array<{ content: Array<{ text?: string }> }> }) {
      seenPrompts.push(input.messages?.[0]?.content?.[0]?.text ?? '')
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ text: '周期总结正文', moodLabel: '平实' }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })) as never)

  await h.bridge.generateSilently('diary', '2026-11-13', signal())
  expect(digestCalls.at(-1)?.options).toEqual({ maxItems: 6, windowDays: 7 })
  expect(seenPrompts.at(-1)).toContain('跨会话摘要条目-6')
  expect(seenPrompts.at(-1)).not.toContain('跨会话摘要条目-7')

  await h.bridge.generateSilently('weekly', '2026-11-13', signal())
  expect(digestCalls.at(-1)?.options).toEqual({ maxItems: 10, windowDays: 14 })
  expect(seenPrompts.at(-1)).toContain('跨会话摘要条目-10')
  expect(seenPrompts.at(-1)).not.toContain('跨会话摘要条目-11')

  await h.bridge.generateSilently('monthly', '2026-11-13', signal())
  expect(digestCalls.at(-1)?.options).toEqual({ maxItems: 12, windowDays: 30 })
  expect(seenPrompts.at(-1)).toContain('跨会话摘要条目-12')
  expect(seenPrompts.at(-1)).not.toContain('跨会话摘要条目-13')

  // Legacy 1-arg service returning <= 3 items continues working safely
  getPetDigestImpl = (_now: number) => [{ summary: '旧版摘要一条' }, { summary: '旧版摘要二条' }]
  await h.bridge.generateSilently('monthly', '2026-11-14', signal())
  expect(seenPrompts.at(-1)).toContain('旧版摘要一条')
  expect(seenPrompts.at(-1)).toContain('旧版摘要二条')
})

it('bills scheduled silent LLM calls in finally on error, abort, and max-tokens while blocking concurrent budget TOCTOU and refunding undispatched permits', async () => {
  const h = await fixture()
  const nowMs = Date.now()
  const arbiter = new AttentionArbiter({
    now: () => nowMs,
    maxDailyBackgroundCalls: 4,
    maxDailyBackgroundTokens: 100_000,
  })
  cleanup.push(async () => { arbiter.dispose() })
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['avenloAttentionArbiter', arbiter])
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }
  const usageSpy = vi.spyOn(arbiter, 'recordBackgroundLlmUsage')

  // 1) Stream finish kind='error' MUST bill usage in finally
  const prepareSpy = vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementationOnce((async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta' as const, text: '{"text":"partial' }
      yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'UPSTREAM_500', message: 'boom' } } }
    },
  })) as never)
  await expect(h.bridge.generateSilently('diary', '2026-11-18', signal(), { scheduled: true })).rejects.toThrow('boom')
  expect(usageSpy).toHaveBeenCalledTimes(1)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedCalls).toBe(1)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedTokens).toBeGreaterThan(0)

  // 2) Stream finish kind='max-tokens' on both budgets MUST bill usage in finally
  prepareSpy.mockImplementation((async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta' as const, text: '{"text":"truncated' }
      yield { type: 'finish' as const, reason: { kind: 'max-tokens' as const } }
    },
  })) as never)
  await expect(h.bridge.generateSilently('diary', '2026-11-19', signal(), { scheduled: true })).rejects.toThrow(/截断/u)
  expect(usageSpy).toHaveBeenCalledTimes(2)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedCalls).toBe(2)

  // 3) Mid-stream abort MUST bill usage in finally
  const abortCtrl = new AbortController()
  prepareSpy.mockImplementationOnce((async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta' as const, text: '{"text":"half' }
      abortCtrl.abort(new Error('caller cancelled mid-stream'))
      yield { type: 'text-delta' as const, text: 'more' }
    },
  })) as never)
  await expect(h.bridge.generateSilently('diary', '2026-11-20', abortCtrl.signal, { scheduled: true })).rejects.toThrow()
  expect(usageSpy).toHaveBeenCalledTimes(3)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedCalls).toBe(3)

  // 4) Failure BEFORE dispatch (prepareCall throws) refunds reservation cleanly so call slot is NOT lost
  prepareSpy.mockRejectedValueOnce(new Error('prepareCall failed before dispatch'))
  await expect(h.bridge.generateSilently('diary', '2026-11-21', signal(), { scheduled: true })).rejects.toThrow('prepareCall failed before dispatch')
  expect(usageSpy).toHaveBeenCalledTimes(3)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedCalls).toBe(3)

  // 5) With only 1 remaining call (3/4 used), two concurrent scheduled calls MUST admit only ONE (no TOCTOU)
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolveGate) => { releaseFirst = resolveGate })
  let startedStreams = 0
  prepareSpy.mockImplementation((async () => ({
    config: {},
    stream: async function* () {
      startedStreams += 1
      await firstGate
      yield { type: 'text-delta' as const, text: JSON.stringify({ text: '并发预算保护测试', moodLabel: '平实' }) }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })) as never)
  const firstCall = h.bridge.generateSilently('diary', '2026-11-22', signal(), { scheduled: true })
  await vi.waitFor(() => { expect(startedStreams).toBe(1) })
  await expect(
    h.bridge.generateSilently('diary', '2026-11-23', signal(), { scheduled: true }),
  ).rejects.toMatchObject({ code: 'DAILY_BUDGET_EXCEEDED' })
  releaseFirst()
  await expect(firstCall).resolves.toMatchObject({ ok: true })
  expect(startedStreams).toBe(1)
  expect(arbiter.getBackgroundLlmBudget(nowMs).usedCalls).toBe(4)
})

it('falls back to root ctx llm service when agent.ctx.get("llm") returns null or non-record', async () => {
  const h = await fixture()
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async () => ({
    config: {},
    stream: async function* () {
      yield { type: 'text-delta' as const, text: JSON.stringify({ text: '回退根服务成功。', moodLabel: '轻松' }) }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    },
  })) as never)

  const origGet = h.a.ctx.get.bind(h.a.ctx)
  for (const badChildLlm of [null, 'broken-non-record']) {
    const getSpy = vi.spyOn(h.a.ctx, 'get').mockImplementation(((name: string, strict?: boolean): unknown => {
      if (name === 'llm') return badChildLlm
      const result: unknown = Reflect.apply(origGet, h.a.ctx, [name, strict])
      return result
    }) as never)
    try {
      expect(await isAgentModelAvailable(h.ctx, h.a, signal())).toBe(true)
      const res = await h.bridge.generateSilently('diary', badChildLlm === null ? '2026-11-24' : '2026-11-25', signal(), {
        preferredAgent: h.a,
      })
      expect(res.ok).toBe(true)
    } finally {
      getSpy.mockRestore()
    }
  }
})

it('re-calls prepareCall on max-tokens retry via 0.4 AuxiliaryModel + prepared.stream', async () => {
  const h = await fixture()
  let calls = 0
  const prepareSpy = vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async () => {
    calls += 1
    const attempt = calls
    return {
      config: {},
      stream: async function* () {
        if (attempt === 1) {
          yield { type: 'text-delta' as const, text: '{"text":"截断' }
          yield { type: 'finish' as const, reason: { kind: 'max-tokens' as const } }
          return
        }
        yield { type: 'text-delta' as const, text: JSON.stringify({ text: '重试重配后生成成功。', moodLabel: '平实' }) }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    }
  }) as never)
  const res = await h.bridge.generateSilently('diary', '2026-11-26', signal(), { preferredAgent: h.a })
  expect(res.ok).toBe(true)
  expect(prepareSpy).toHaveBeenCalledTimes(2)
})

it('uses stable static system prefix across silent calls and avoids double-run quality retry on valid scheduled dayplan JSON', async () => {
  const h = await fixture()
  const provideFn: unknown = Reflect.get(h.ctx, 'provide')
  if (typeof provideFn === 'function') {
    Reflect.apply(provideFn, h.ctx, ['agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    }])
  }
  for (const day of ['2026-11-10', '2026-11-11', '2026-11-12'] as const) {
    await h.store.applyLife({
      kind: 'dayplan',
      date: day,
      title: `${day} 历史日程`,
      mood: '平静',
      items: [
        { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
        { start: '08:00', end: '14:00', activity: '整理代码笔记', location: '窗边书桌', detail: '', with: '' },
        { start: '14:00', end: '22:00', activity: '调试接口性能', location: '窗边书桌', detail: '', with: '' },
        { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
      ],
    }, { human: true }, signal())
  }

  const seenSystems: string[] = []
  const seenUsers: string[] = []
  let calls = 0
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementation((async (opts: { maxTokens?: number }) => {
    expect(opts.maxTokens).toBeLessThanOrEqual(3072)
    return {
      config: {},
      stream: async function* (input: { system?: string; messages?: Array<{ content: Array<{ text?: string }> }> }) {
        calls += 1
        seenSystems.push(input.system ?? '')
        seenUsers.push(input.messages?.[0]?.content?.[0]?.text ?? '')
        yield {
          type: 'text-delta' as const,
          text: JSON.stringify({
            title: '单趟有效定时日程',
            mood: '平静',
            dayType: '工作日',
            hint: '按当前状态稳步安排',
            items: [
              { start: '00:00', end: '08:00', activity: '夜间睡眠', location: '卧室床边', detail: '', with: '' },
              { start: '08:00', end: '14:00', activity: '整理代码笔记', location: '窗边书桌', detail: '', with: '' },
              { start: '14:00', end: '22:00', activity: '调试接口性能', location: '窗边书桌', detail: '', with: '' },
              { start: '22:00', end: '24:00', activity: '夜间休息', location: '卧室床边', detail: '', with: '' },
            ],
          }),
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    }
  }) as never)

  // 定时后台生成（scheduled: true）：合法 JSON 产物单趟直接落盘，不触发二次质检重跑
  await h.bridge.generateSilently('dayplan', '2026-11-13', signal(), { scheduled: true })
  expect(calls).toBe(1)
  await h.bridge.generateSilently('tomorrow', '2026-11-14', signal(), { scheduled: true })
  expect(calls).toBe(2)

  // system 前缀在跨日调用间字节级完全一致（支持前缀缓存），且动态日期仅在 user 消息中
  expect(seenSystems[0]).toBe(seenSystems[1])
  expect(seenSystems[0]).toContain('输出 JSON 结构与严格规范')
  expect(seenSystems[0]).not.toContain('2026-11-13')
  expect(seenSystems[0]).not.toContain('2026-11-14')
  expect(seenUsers[0]).toContain('2026-11-13')
  expect(seenUsers[1]).toContain('2026-11-14')
})
