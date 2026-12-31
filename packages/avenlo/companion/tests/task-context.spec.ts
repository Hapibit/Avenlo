import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, LlmAdapter, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { SessionCommandController } from '../../../api/session-controller/src/commands.ts'
import { ApiSessionAgentController } from '../../../api/session-controller/src/agent.ts'

const cleanup: (() => Promise<void>)[] = []
const signal = () => new AbortController().signal
const owner = { human: true } as const
const item = { start: '00:00', end: '24:00', activity: '读书', location: '家', detail: '', with: '' }
const runtimeText = (request: GenerateOptions): string => {
  const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  return runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}
type TaskSnapshot = {
  bodies: { day: string; capturedAt: string; config: { note: string } }[]
  tasks: {
    request: { requestId: string; authorization?: string }
    bodyRef: number
    life?: { range: { from: string; to: string } | null }
  }[]
}

function taskSnapshot(request: GenerateOptions): TaskSnapshot {
  const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  if (runtime?.role !== 'user' || runtime.source?.kind !== 'runtime-context' || runtime.source.form !== 'snapshot') throw new Error('missing runtime snapshot')
  const task = runtime.source.sections.find(section => section.name === 'avenlo-companion:task')
  if (task === undefined) throw new Error('missing task context section')
  return JSON.parse(task.text) as TaskSnapshot
}
const userText = (request: GenerateOptions): string => request.messages
  .filter(message => message.role === 'user' && message.source?.kind === 'user')
  .flatMap(message => message.content.map(block => block.type === 'text' ? block.text : '')).join('\n')

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  onRequest: ((request: GenerateOptions, index: number) =>
    Promise<'overflow' | 'work' | { name: string; arguments: object } | undefined> | Promise<void>) | undefined
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.length
    this.requests.push(request)
    const action = await this.onRequest?.(request, index)
    if (action === 'overflow') throw new LlmError('fixture overflow', CONTEXT_WINDOW_EXCEEDED_CODE)
    if (action === 'work' || typeof action === 'object') {
      const tool = action === 'work' ? { name: 'task_context_work', arguments: {} } : action
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`task-context-${index}`), name: tool.name, arguments: JSON.stringify(tool.arguments) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '完成' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-task-context-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-task-context-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
  const adapter = new CapturingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.tools.register(defineContentToolFixture({ name: 'task_context_work', description: '继续当前任务。', parameters: {}, async execute() { return [{ type: 'text', text: '继续' }] } }))
  const loop = await mountAgentLoopTestHarness(ctx)
  const a = await createChatRootAgent(ctx, SessionId('task-context-root-a'), { provider: 'mock', model: 'mock' })
  const b = await createChatRootAgent(ctx, SessionId('task-context-root-b'), { provider: 'mock', model: 'mock' })
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  const unregister = ctx.systemPrompt.context({ name: 'avenlo-companion:task', order: 240, required: true, interpolate: false,
    text: context => context.agent === undefined ? '' : bridge.renderContext(context.agent, context.signal ?? lifetime.signal) })
  cleanup.push(async () => { unregister(); bridge.dispose() })
  return { root, store, ctx, adapter, loop, a, b, lifetime, bridge }
}

it('provides the claimed week and current body to the first actual model request', async () => {
  const h = await fixture()
  const now = new Date(2026, 10, 13, 12).getTime()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  await h.store.applyLife({ kind: 'diary', date: '2024-12-31', text: '周内已有日记' }, owner, signal())
  await h.store.applyLife({ kind: 'dayplan', date: '2025-01-05', title: '周日计划', mood: '', items: [item] }, owner, signal())
  await h.store.applyLife({ kind: 'dayplan', date: '2025-01-06', title: '范围外计划', mood: '', items: [item] }, owner, signal())
  await h.store.updateBody({ note: '当前身体说明', alwaysPrompt: '身体长期说明', extraPrompt: '身体当天说明' }, signal())
  const receipt = await h.bridge.enqueue(h.a, 'weekly', '2025-01-01', signal())
  await h.a.whenIdle()
  expect(h.adapter.requests).toHaveLength(1)
  const request = h.adapter.requests[0]!
  const context = runtimeText(request)
  const snapshot = taskSnapshot(request)
  expect(request.sessionId).toBe(h.a.session.id)
  expect(context).toContain(receipt.requestId)
  expect(context).toContain('2024-12-30')
  expect(context).toContain('2025-01-05')
  expect(context).toContain('周内已有日记')
  expect(context).toContain('周日计划')
  expect(context).not.toContain('范围外计划')
  expect(context).toContain('当前身体说明')
  expect(context).toContain('身体长期说明')
  expect(context).toContain('身体当天说明')
  expect(context).toContain('2026-11-13')
  expect(snapshot.tasks[0]?.request.requestId).toBe(receipt.requestId)
  expect(snapshot.tasks[0]?.life?.range).toEqual({ from: '2024-12-30', to: '2025-01-05' })
  expect(snapshot.bodies[snapshot.tasks[0]!.bodyRef]).toMatchObject({ day: '2026-11-13', capturedAt: new Date(now).toISOString(), config: { note: '当前身体说明' } })
  expect(userText(request)).not.toContain('周内已有日记')
  expect(userText(request)).not.toContain('当前身体说明')
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '普通对话' }] }))
  await h.a.whenIdle()
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain(receipt.requestId)
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain('周内已有日记')
})

it.each(['steer', 'edit', 'remove'] as const)('handles the official controller queue %s without losing or reusing authority', async (action) => {
  const h = await fixture()
  let release = () => {}, started = () => {}, allowed = false
  const entered = new Promise<void>((resolve) => { started = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  cleanup.push(async () => { release() })
  let requestId = ''
  h.adapter.onRequest = async (_request, index) => {
    if (index === 0) { started(); await held; return 'work' }
    try { h.bridge.authorize(h.a, requestId, { kind: 'diary', date: '2026-11-13', text: '保存' }, signal(), 1); allowed = true }
    catch { allowed = false }
  }
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '先处理这一回合' }] }))
  await entered
  requestId = (await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).requestId
  await h.store.updateBody({ note: '队列操作后的当前资料' }, signal())
  const queued = h.a.inbox.nextTurn[0]!
  await h.ctx.plugin(TypertRegistry)
  const agents = new ApiSessionAgentController(h.ctx)
  const controller = new SessionCommandController(h.ctx, agents, h.root)
  Object.defineProperty(h.ctx, 'fileUploads', { value: { retirePrompt: vi.fn() }, configurable: true })
  await controller.updateQueue({ sessionId: h.a.session.id, itemId: queued.id,
    action: action === 'edit' ? { kind: 'edit', content: [{ type: 'text', text: '编辑后的普通消息' }] } : { kind: action } })
  if (action === 'edit') await controller.updateQueue({ sessionId: h.a.session.id, itemId: queued.id, action: { kind: 'steer' } })
  release()
  await h.a.whenIdle()
  const context = runtimeText(h.adapter.requests[1]!)
  if (action === 'steer') {
    expect(context).toContain(requestId)
    expect(context).toContain('队列操作后的当前资料')
    expect(allowed).toBe(true)
  } else {
    expect(context).not.toContain(requestId)
    expect(allowed).toBe(false)
    expect(() => h.bridge.authorize(h.a, requestId, { kind: 'diary', date: '2026-11-13', text: '保存' }, signal(), 1)).toThrow()
  }
})

it('keeps queued intents invisible and reads changes made before claim', async () => {
  const h = await fixture()
  const followup = vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-turn', message) })
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '排队后添加的日记' }, owner, signal())
  await h.store.updateBody({ note: '排队后更新的身体说明' }, signal())
  followup.mockRestore()
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '启动队列' }] }))
  await h.a.whenIdle()
  const context = runtimeText(h.adapter.requests[0]!)
  expect(context).toContain(receipt.requestId)
  expect(context).toContain('排队后添加的日记')
  expect(context).toContain('排队后更新的身体说明')
})

it('refreshes the same step after overflow using the latest Store data', async () => {
  const h = await fixture()
  await h.store.updateBody({ note: '重试前说明', alwaysPrompt: '重试前可删除说明' }, signal())
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '重试前的日记' }, owner, signal())
  const diary = h.store.lifeOverview('2026-11-13').diary.find(entry => entry.text === '重试前的日记')!
  h.adapter.onRequest = async (_request, index) => index === 0 ? 'overflow' : undefined
  h.ctx.on('agent/request-finish', async ({ reason }, next) => {
    if (reason.kind !== 'error') return next()
    return {
      kind: 'retry' as const,
      beforeResend: async () => {
        await h.store.updateBody({ note: '重试后说明', alwaysPrompt: '' }, signal())
        await h.store.applyLife({ kind: 'diary-edit', id: diary.id, date: diary.date, expectedText: diary.text, text: '重试后的日记' }, owner, signal())
      },
    }
  })
  await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  await h.a.whenIdle()
  expect(h.adapter.requests).toHaveLength(2)
  expect(runtimeText(h.adapter.requests[0]!)).toContain('重试前说明')
  expect(runtimeText(h.adapter.requests[0]!)).toContain('重试前可删除说明')
  expect(runtimeText(h.adapter.requests[0]!)).toContain('重试前的日记')
  expect(runtimeText(h.adapter.requests[1]!)).toContain('重试后说明')
  expect(runtimeText(h.adapter.requests[1]!)).toContain('重试后的日记')
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain('重试前说明')
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain('重试前可删除说明')
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain('重试前的日记')
  expect(h.a.session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(1)
})

it('keeps every claimed task in one turn and excludes another root and child', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '第一目标资料' }, owner, signal())
  await h.store.applyLife({ kind: 'diary', date: '2026-11-14', text: '第二目标资料' }, owner, signal())
  const followup = vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-step', message) })
  const first = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  const second = await h.bridge.enqueue(h.a, 'diary', '2026-11-14', signal())
  followup.mockRestore()
  let childCompleted = false
  h.adapter.onRequest = async (_request, index) => {
    if (index === 0) {
      const child = await h.ctx.agents.create({ sessionId: SessionId('task-context-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
      try {
        child.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '子任务' }] }))
        h.b.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '另一根会话' }] }))
        await Promise.all([child.agent.whenIdle(), h.b.whenIdle()])
        childCompleted = child.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind === 'completed'
      } finally { await child.dispose() }
    }
  }
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }))
  await h.a.whenIdle()
  const context = runtimeText(h.adapter.requests[0]!)
  expect(context).toContain(first.requestId)
  expect(context).toContain(second.requestId)
  expect(context).toContain('第一目标资料')
  expect(context).toContain('第二目标资料')
  expect(childCompleted).toBe(true)
  const childRequest = h.adapter.requests.find(request => request.sessionId === 'task-context-child')
  const otherRequest = h.adapter.requests.find(request => request.sessionId === h.b.session.id)
  expect(childRequest).toBeDefined()
  expect(otherRequest).toBeDefined()
  expect(runtimeText(childRequest!)).not.toContain(first.requestId)
  expect(runtimeText(childRequest!)).not.toContain('第一目标资料')
  expect(runtimeText(otherRequest!)).not.toContain(second.requestId)
  expect(runtimeText(otherRequest!)).not.toContain('第二目标资料')
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
})

it('clears the live task projection for a fork while retaining the inherited history as the official fork specifies', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '已完成回合资料' }, owner, signal())
  await h.store.applyLife({ kind: 'diary', date: '2026-11-14', text: '当前未完成回合资料' }, owner, signal())
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  await h.a.whenIdle()
  h.adapter.onRequest = async (_request, index) => {
    if (index !== 1) return
    // The in-process fork provider copies only the completed-turn prefix.
    const events = h.a.session.snapshotEvents(), lastEnd = events.findLast(event => event.type === 'turn/end')
    if (lastEnd === undefined) throw new Error('missing completed parent turn')
    const seed = events.slice(0, lastEnd.seq + 1)
    const forkData = await h.ctx.sessionData.create(
      buildSessionHeader(SessionId('task-context-fork'), {
        isSeeded: true,
        parentSession: h.a.session.id,
        origin: 'subagent',
      }),
      { seed, inheritedEventCount: SessionLogOffset(seed.length) },
    )
    const child = await h.ctx.agents.createFromData(forkData, { agentOptions: { provider: 'mock', model: 'mock' } })
    let childEvents: readonly unknown[] = []
    try {
      child.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '分叉子任务' }] }))
      await child.agent.whenIdle()
      childEvents = child.agent.session.snapshotEvents()
    } finally { await child.dispose() }
    expect(JSON.stringify(childEvents)).toContain('已完成回合资料')
  }
  const active = await h.bridge.enqueue(h.a, 'diary', '2026-11-14', signal())
  await h.a.whenIdle()
  const fork = h.adapter.requests.find(request => request.sessionId === 'task-context-fork')
  expect(fork).toBeDefined()
  expect(runtimeText(fork!)).not.toContain(receipt.requestId)
  expect(runtimeText(fork!)).not.toContain(active.requestId)
  expect(runtimeText(fork!)).not.toContain('已完成回合资料')
  expect(runtimeText(h.adapter.requests[1]!)).toContain('当前未完成回合资料')
  expect(JSON.stringify(fork!.messages)).toContain('2026-11-13')
  expect(JSON.stringify(fork!.messages)).not.toContain('当前未完成回合资料')
})

it('uses the target month and the last supported day for actual generation requests', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2024-02-29', text: '闰日月内日记' }, owner, signal())
  await h.store.applyLife({ kind: 'diary', date: '2024-03-01', text: '下个月日记' }, owner, signal())
  await h.store.applyLife({ kind: 'dayplan', date: '9999-12-31', title: '末日日程', mood: '', items: [item] }, owner, signal())
  await h.bridge.enqueue(h.a, 'monthly', '2024-02-12', signal())
  await h.a.whenIdle()
  expect(runtimeText(h.adapter.requests[0]!)).toContain('闰日月内日记')
  expect(runtimeText(h.adapter.requests[0]!)).not.toContain('下个月日记')
  await h.bridge.enqueue(h.a, 'dayplan', '9999-12-31', signal())
  await h.a.whenIdle()
  expect(runtimeText(h.adapter.requests[1]!)).toContain('末日日程')
})

it('provides the target ISO week of plans when evolving a schedule', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'dayplan', date: '2026-11-09', title: '本周过去的日程', mood: '', items: [item] }, owner, signal())
  await h.store.applyLife({ kind: 'dayplan', date: '2026-11-08', title: '上一周的日程', mood: '', items: [item] }, owner, signal())
  await h.store.applyLife({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '已有作息' }, owner, signal())
  const receipt = await h.bridge.enqueue(h.a, 'schedule', '2026-11-13', signal())
  await h.a.whenIdle()
  const request = h.adapter.requests[0]!, snapshot = taskSnapshot(request)
  expect(runtimeText(request)).toContain(receipt.requestId)
  expect(runtimeText(request)).toContain('已有作息')
  expect(runtimeText(request)).toContain('本周过去的日程')
  expect(runtimeText(request)).not.toContain('上一周的日程')
  expect(snapshot.tasks[0]?.life?.range).toEqual({ from: '2026-11-09', to: '2026-11-15' })
})

it('uses only saved persona context for a transient style trial', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '试说无需携带的日记' }, owner, signal())
  await h.store.updateBody({ note: '试说身体说明' }, signal())
  let capturedPrompt = ''
  vi.spyOn(h.ctx.llm, 'prepareCall').mockImplementationOnce(async () => ({
    config: { provider: 'mock', model: 'mock' },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    adapterDefaults: {},
    async *stream(req) {
      const firstBlock = req.messages[0]?.content[0]
      capturedPrompt = firstBlock?.type === 'text' ? firstBlock.text : ''
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '试说正文' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '试说正文' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))
  const before = h.a.session.snapshotEvents()
  await expect(h.bridge.enqueueTrial(h.a, signal())).resolves.toEqual({ text: '试说正文' })
  const prompt = capturedPrompt
  expect(prompt).toContain(h.store.persona().name)
  expect(prompt).not.toContain('试说身体说明')
  expect(prompt).not.toContain('试说无需携带的日记')
  expect(prompt).not.toContain('request_id')
  expect(h.a.session.snapshotEvents()).toEqual(before)
})

it('retains read-only context when a real queued request expires before claim', async () => {
  const h = await fixture()
  const now = new Date(2026, 10, 13, 12).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await h.store.updateBody({ note: '过期任务的身体说明' }, signal())
  let release = () => {}, started = () => {}, denied = false, requestId = ''
  const entered = new Promise<void>((resolve) => { started = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  cleanup.push(async () => { release() })
  h.adapter.onRequest = async (_request, index) => {
    if (index === 0) { started(); await held }
    if (index === 1) {
      try { h.bridge.authorize(h.a, requestId, { kind: 'diary', date: '2026-11-13', text: '过期' }, signal(), 2) }
      catch { denied = true }
    }
  }
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '先处理这一回合' }] }))
  await entered
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  requestId = receipt.requestId
  clock.mockReturnValue(now + 15 * 60_000)
  release()
  await h.a.whenIdle()
  const context = runtimeText(h.adapter.requests[1]!)
  expect(context).toContain(receipt.requestId)
  expect(context).toContain('过期任务的身体说明')
  expect(taskSnapshot(h.adapter.requests[1]!).tasks[0]?.request).toMatchObject({ authorization: 'expired' })
  expect(denied).toBe(true)
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
})

it('keeps an already claimed task in a long turn after its write authorization expires', async () => {
  const h = await fixture()
  const now = new Date(2026, 10, 13, 12).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await h.store.updateBody({ note: '长回合身体说明' }, signal())
  let requestId = '', denied = false
  h.adapter.onRequest = async (_request, index) => {
    if (index !== 0) return
    clock.mockReturnValue(now + 15 * 60_000)
    try { h.bridge.authorize(h.a, requestId, { kind: 'diary', date: '2026-11-13', text: '过期不能写' }, signal(), 1) }
    catch { denied = true }
    return 'work'
  }
  const hold = vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-step', message) })
  requestId = (await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).requestId
  hold.mockRestore()
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '启动' }] }))
  await h.a.whenIdle()
  expect(denied).toBe(true)
  expect(runtimeText(h.adapter.requests[1]!)).toContain(requestId)
  expect(runtimeText(h.adapter.requests[1]!)).toContain('长回合身体说明')
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
})

it('clears the current projection after cancellation and does not reuse it in the next actual request', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date: '2026-11-13', text: '取消前的任务资料' }, owner, signal())
  let release = () => {}, started = () => {}
  const entered = new Promise<void>((resolve) => { started = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  cleanup.push(async () => { release() })
  h.adapter.onRequest = async (_request, index) => { if (index === 0) { started(); await wait } }
  const receipt = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  await entered
  expect(runtimeText(h.adapter.requests[0]!)).toContain('取消前的任务资料')
  h.a.cancel({ kind: 'user' })
  release()
  await h.a.whenIdle()
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
  expect(() => h.bridge.authorize(h.a, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '取消后' }, signal(), 1)).toThrow()
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '普通对话' }] }))
  await h.a.whenIdle()
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain(receipt.requestId)
  expect(runtimeText(h.adapter.requests[1]!)).not.toContain('取消前的任务资料')
})

it('removes a disposed root and its claimed task from the projection', async () => {
  const h = await fixture()
  const root = await h.ctx.agents.create({ sessionId: SessionId('task-context-disposed-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  let release = () => {}, started = () => {}
  const entered = new Promise<void>((resolve) => { started = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  let disposed = false
  cleanup.push(async () => { release(); if (!disposed) await root.dispose() })
  await h.store.updateBody({ note: '销毁前的任务资料' }, signal())
  h.adapter.onRequest = async () => { started(); await wait }
  const receipt = await h.bridge.enqueue(root.agent, 'diary', '2026-11-13', signal())
  await entered
  expect(runtimeText(h.adapter.requests[0]!)).toContain('销毁前的任务资料')
  const disposing = root.dispose()
  release()
  await disposing
  disposed = true
  expect(h.bridge.renderContext(root.agent, signal())).toBe('')
  expect(() => h.bridge.authorize(root.agent, receipt.requestId, { kind: 'diary', date: '2026-11-13', text: '销毁后' }, signal(), 1)).toThrow()
  await expect(h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())).resolves.toMatchObject({ queued: true })
  await h.a.whenIdle()
})

it('retains context after consuming a ticket for the next step and permits a new request for that target', async () => {
  const h = await fixture()
  const command = { kind: 'diary' as const, date: '2026-11-13', text: '刚保存的角色日记' }
  let firstId = '', nextId = ''
  h.adapter.onRequest = async (_request, index) => {
    if (index !== 0) return
    const permission = h.bridge.authorize(h.a, firstId, command, signal(), 1)
    await h.store.applyLife(command, { human: false, sessionId: h.a.session.id, ...permission }, signal())
    expect(() => h.bridge.authorize(h.a, firstId, command, signal(), 1)).toThrow()
    nextId = (await h.bridge.enqueue(h.a, 'diary', command.date, signal())).requestId
    return 'work'
  }
  const hold = vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-step', message) })
  firstId = (await h.bridge.enqueue(h.a, 'diary', command.date, signal())).requestId
  hold.mockRestore()
  h.a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '启动' }] }))
  await h.a.whenIdle()
  expect(h.adapter.requests.length).toBeGreaterThanOrEqual(3)
  const secondStep = runtimeText(h.adapter.requests[1]!)
  expect(secondStep).toContain(firstId)
  expect(secondStep).toContain('刚保存的角色日记')
  expect(secondStep).not.toContain(nextId)
  expect(runtimeText(h.adapter.requests[2]!)).toContain(nextId)
})

it('clears discarded, expired, canceled and unloaded intents and never grants a trial write', async () => {
  const h = await fixture()
  const now = new Date(2026, 10, 13, 12).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const hold = vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-turn', message) })
  const discarded = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  h.a.inbox.clear()
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
  expect(() => h.bridge.authorize(h.a, discarded.requestId, { kind: 'diary', date: '2026-11-13', text: '无效' }, signal(), 1)).toThrow()
  const expired = await h.bridge.enqueue(h.a, 'diary', '2026-11-13', signal())
  h.loop.claim(h.a, 'next-turn', 1)
  clock.mockReturnValue(now + 15 * 60_000)
  expect(h.bridge.renderContext(h.a, signal())).toContain(expired.requestId)
  expect(() => h.bridge.authorize(h.a, expired.requestId, { kind: 'diary', date: '2026-11-13', text: '过期' }, signal(), 1)).toThrow()
  clock.mockReturnValue(now)
  const trial = createUserMessage({
    source: { kind: 'avenlo-companion-generation', requestId: 'legacy-trial', purpose: 'style-trial' },
    content: [{ type: 'text', text: '历史试说' }],
  })
  h.a.inbox.append('next-turn', trial)
  h.loop.claim(h.a, 'next-turn', 1)
  expect(() => h.bridge.authorize(h.a, trial.source.requestId, { kind: 'diary', date: '2026-11-13', text: '试说不能保存' }, signal(), 1)).toThrow()
  const canceled = new AbortController(); canceled.abort()
  expect(h.bridge.renderContext(h.a, canceled.signal)).toBe('')
  h.lifetime.abort()
  expect(h.bridge.renderContext(h.a, signal())).toBe('')
  await expect(h.bridge.enqueueTrial(h.a, signal())).rejects.toThrow()
  hold.mockRestore()
})
