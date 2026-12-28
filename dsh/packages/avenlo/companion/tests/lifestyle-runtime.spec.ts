import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { registerLifestyleTools } from '../src/lifestyle-tools.ts'
import { defaultLifeSettings } from '../src/life.ts'
import { listPersonalTodosOp, resolvePersonalTodoService } from '../src/personal-todo-service.ts'
import { CompanionStore } from '../src/store.ts'
import { checkGrowthRetention } from '../src/growth-retention.ts'
import { registerCompanionTools } from '../src/tools.ts'
import { readKvSnapshot, writeRawKv } from './fixtures/sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool, executeToolViaPipeline } from './fixtures/test-helpers.ts'

const cleanup: (() => Promise<void>)[] = []
const date = '2026-11-13'
const signal = () => new AbortController().signal

function submitLegacyTrial(agent: Agent): void {
  agent.followup(createUserMessage({
    source: { kind: 'avenlo-companion-generation', requestId: 'legacy-trial', purpose: 'style-trial' },
    content: [{ type: 'text', text: '历史试说' }],
  }))
}
const item = { start: '09:00', end: '10:00', activity: '读书', location: '家', detail: '', with: '' }
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
})

class FakeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  next: ((request: GenerateOptions) => { name: string; arguments: object }) | undefined
  onRequest: ((request: GenerateOptions, index: number) => { name: string; arguments: object } | undefined) | undefined
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const call = this.onRequest?.(request, this.requests.length - 1) ?? this.next?.(request)
    this.next = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`life-${this.requests.length}`), name: call.name, arguments: JSON.stringify(call.arguments) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '完成' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

function parsed(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value) || typeof result.value.result !== 'string') throw new Error('missing tool JSON result')
  return JSON.parse(result.value.result) as Record<string, unknown>
}

async function fixture(withQuery = true) {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 13, 10).getTime())
  const root = await mkdtemp(join(tmpdir(), 'avenlo-lifestyle-loop-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-lifestyle-loop-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const path = join(root, 'avenlo-core.sqlite')
  writeRawKv(path, 'life_settings', JSON.stringify(defaultLifeSettings()))
  const store = await CompanionStore.open(path), ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  if (withQuery) await ctx.plugin(TestSessionQueryEngine)
  const adapter = new FakeAdapter(); ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const a = await createChatRootAgent(ctx, SessionId('life-root-a'), { provider: 'mock', model: 'mock' })
  const b = await createChatRootAgent(ctx, SessionId('life-root-b'), { provider: 'mock', model: 'mock' })
  await store.attachSession(a.session.id)
  await store.attachSession(b.session.id)
  const lifetime = new AbortController(), bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  cleanup.push(async () => { lifetime.abort(); bridge.dispose() })
  let publications = 0, serial = 0
  const unregisterA = registerLifestyleTools(a.ctx, a, store, () => { publications++ }, lifetime.signal, bridge)
  const unregisterB = registerLifestyleTools(b.ctx, b, store, () => { publications++ }, lifetime.signal, bridge)
  cleanup.push(async () => { unregisterA(); unregisterB() })
  const call = (name: string, args: object, agent: Agent = a, abort = signal()) => executeSingleTool(ctx, {
    name, arguments: args, agent, callId: ToolCallId(`direct-${++serial}`), signal: abort,
  })
  const send = async (name: string, args: object, agent: Agent = a, text = '请完成模拟角色操作。') => {
    adapter.next = () => ({ name, arguments: args })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `request-${++serial}` } }))
    await agent.whenIdle()
    const event = agent.session.snapshotEvents().findLast(entry => entry.type === 'tool/result')
    if (event?.type !== 'tool/result') throw new Error('missing model tool result')
    return event.data.message
  }
  const reopen = () => CompanionStore.open(path)
  return {
    root, path, ctx, adapter, loop, a, b, store, bridge, lifetime,
    call, send, reopen, unregisterB, publications: () => publications,
  }
}

it('keeps reads available and refuses historical writes when the Session Query service is absent', async () => {
  const h = await fixture(false)
  expect((await h.call('avenlo_companion_life', { action: 'get' })).isError).toBe(false)
  const write = await h.call('avenlo_companion_life', {
    action: 'write',
    command: { kind: 'diary', date, text: '不可保存' },
  })
  expect(write.isError).toBe(true)
  expect(JSON.stringify(write)).toContain('Session 查询服务不可用')
  expect(h.store.lifeOverview(date).diary).toEqual([])
})

it('executes model tool calls through the real loop, persists simulated life and body, and publishes after saving', async () => {
  const h = await fixture()
  const result = await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: '模拟角色今天读了一本书' } })
  expect(result.isError).not.toBe(true)
  expect(JSON.stringify(result.content)).toContain('saved')
  expect((await h.reopen()).lifeOverview(date).diary).toMatchObject([{ text: '模拟角色今天读了一本书', source: h.a.session.id }])
  expect(h.publications()).toBe(1)
  const before = h.store.snapshot().vitals.current
  const body = await h.send('avenlo_companion_body', { action: 'annoy' })
  expect(body.isError).not.toBe(true)
  expect((await h.reopen()).bodyOverview('2026-11', date).moodLabel).toBe('有点生气')
  expect((await h.reopen()).snapshot().mood.lastSource?.sessionId).toBe(h.a.session.id)
  expect((await h.reopen()).snapshot().vitals.current).toEqual(before)
  expect(h.publications()).toBe(2)
  expect(h.adapter.requests[0]!.tools!.find(tool => tool.name === 'avenlo_companion_life')?.parameters).toMatchObject({ properties: {
    command: { type: 'object' }, date: { type: 'string' }, period: { enum: ['daily', 'weekly', 'monthly'] },
    offset: { type: 'integer' }, limit: { type: 'integer' }, itemOffset: { type: 'integer' }, itemLimit: { type: 'integer' },
  } })
})

it('reads only the current Session and owner UI records, bounds output, and never exposes legacy unowned records', async () => {
  const h = await fixture()
  for (let i = 0; i < 12; i++) await h.store.applyLife({ kind: 'diary', date, text: `本会话${i}` }, { human: false, sessionId: h.a.session.id }, signal())
  await h.store.applyLife({ kind: 'diary', date, text: '主人日记' }, { human: true }, signal())
  await h.store.applyLife({ kind: 'diary', date, text: '其他会话日记' }, { human: false, sessionId: h.b.session.id }, signal())
  await h.store.applyLife({ kind: 'review', date, period: 'daily', text: '其他会话复盘' }, { human: false, sessionId: h.b.session.id }, signal())
  await h.store.applyLife({ kind: 'promise', text: '本会话承诺' }, { human: false, sessionId: h.a.session.id }, signal())
  await h.store.applyLife({ kind: 'promise', text: '其他会话承诺' }, { human: false, sessionId: h.b.session.id }, signal())
  await h.store.applyLife({ kind: 'dayplan', date, title: '其他会话日程', mood: '', items: [item] }, { human: false, sessionId: h.b.session.id }, signal())
  await h.store.applyLife({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '其他会话作息' }, { human: false, sessionId: h.b.session.id }, signal())
  const result = await h.send('avenlo_companion_life', { action: 'get' })
  expect(result.isError).not.toBe(true)
  const payload = JSON.parse(result.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>
  const text = JSON.stringify(payload)
  expect(text).toContain('主人日记'); expect(text).toContain('本会话承诺')
  expect(text).not.toContain('其他会话')
  expect(payload).toMatchObject({ simulated: true, diary: { count: 13, more: true }, schedule: null, today: null })

  const legacyRoot = join(h.root, 'legacy')
  await mkdir(legacyRoot)
  const legacyDbPath = join(legacyRoot, 'avenlo-core.sqlite')
  writeRawKv(legacyDbPath, 'life_settings', JSON.stringify(defaultLifeSettings()))
  const legacyStore = await CompanionStore.open(legacyDbPath)
  await legacyStore.applyLife({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '暂存' }, { human: true }, signal())
  await legacyStore.applyLife({ kind: 'diary', date, text: '无来源旧日记' }, { human: true }, signal())
  await legacyStore.applyLife({ kind: 'review', date, period: 'daily', text: '无来源旧复盘' }, { human: true }, signal())
  await legacyStore.applyLife({ kind: 'dayplan', date, title: '无来源旧日程', mood: '', items: [item] }, { human: true }, signal())
  const oldView = legacyStore.lifeOverview(date)
  const { source: _planSource, ...noPlanSource } = oldView.today!
  const legacy = legacyStore.lifeOverview(date).schedule
  const { source: _source, ...noSource } = { ...legacy, note: '无来源旧作息' }
  const db = openCompanionCoreDb(legacyDbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      for (const entry of oldView.diary) {
        prepare('UPDATE companion_diary SET payload_json = ? WHERE id = ?').run(JSON.stringify({ ...entry, source: '' }), entry.id)
      }
      prepare('UPDATE companion_reviews SET payload_json = ? WHERE period_key = ?').run(JSON.stringify({ ...oldView.reviews[0]!, meta: {} }), `daily:${date}`)
      prepare('UPDATE companion_dayplans SET payload_json = ? WHERE date = ?').run(JSON.stringify(noPlanSource), date)
      prepare("UPDATE companion_kv SET value_json = ? WHERE key = 'schedule'").run(JSON.stringify(noSource))
    })
  } finally {
    db.close()
  }
  const reopened = await CompanionStore.open(legacyDbPath)
  const legacyAgent = await h.loop.create(SessionId('life-legacy'), { provider: 'mock', model: 'mock' })
  const dispose = registerLifestyleTools(legacyAgent.ctx, legacyAgent, reopened, () => {}, h.lifetime.signal)
  const oldResult = parsed(await h.call('avenlo_companion_life', { action: 'get' }, legacyAgent))
  expect(oldResult).toMatchObject({ schedule: null, today: null, diary: { count: 0 }, reviews: { count: 0 } })
  expect(JSON.stringify(oldResult)).not.toContain('无来源旧')
  dispose()
})

it('keeps the recent view for the old get and reads explicit days and periods at their range end', async () => {
  const h = await fixture()
  for (const [day, text] of [
    ['2020-12-28', '周一日记'], ['2021-01-03', '周末日记'], ['2021-01-04', '下周日记'],
    ['2028-02-29', '闰日日记'], ['9999-12-31', '历法末日日记'],
  ] as const) await h.store.applyLife({ kind: 'diary', date: day, text }, { human: true }, signal())
  for (const [day, title] of [['2021-01-03', '周末日程'], ['2028-02-29', '闰日日程'], ['9999-12-31', '历法末日日程']] as const) {
    await h.store.applyLife({ kind: 'dayplan', date: day, title, mood: '', items: [item] }, { human: true }, signal())
  }
  await h.store.applyLife({ kind: 'diary', date: '2028-02-29', text: '其他会话闰日' }, { human: false, sessionId: h.b.session.id }, signal())
  const overview = vi.spyOn(h.store, 'lifeOverview')
  const recent = parsed(await h.call('avenlo_companion_life', { action: 'get' }))
  expect(overview).toHaveBeenLastCalledWith(date)
  expect(recent).toMatchObject({ day: date, simulated: true, diary: { count: 5, more: false }, today: null, tomorrow: null })

  const daily = parsed(await h.call('avenlo_companion_life', { action: 'get', date: '2028-02-29' }))
  expect(overview).toHaveBeenLastCalledWith('2028-02-29')
  expect(daily).toMatchObject({ range: { from: '2028-02-29', to: '2028-02-29' }, diary: { count: 1 }, dayplans: { count: 1 } })
  expect(JSON.stringify(daily)).toContain('闰日日记')
  expect(JSON.stringify(daily)).toContain('闰日日程')
  expect(JSON.stringify(daily)).not.toContain('其他会话闰日')
  expect(JSON.stringify(daily)).not.toContain('周末日记')

  const week = parsed(await h.call('avenlo_companion_life', { action: 'get', date: '2021-01-01', period: 'weekly' }))
  expect(overview).toHaveBeenLastCalledWith('2021-01-03')
  expect(week).toMatchObject({ range: { from: '2020-12-28', to: '2021-01-03' }, diary: { count: 2 }, dayplans: { count: 1 } })
  expect(JSON.stringify(week)).toContain('周一日记')
  expect(JSON.stringify(week)).toContain('周末日程')
  expect(JSON.stringify(week)).not.toContain('下周日记')

  const currentMonth = parsed(await h.call('avenlo_companion_life', { action: 'get', period: 'monthly' }))
  expect(overview).toHaveBeenLastCalledWith('2026-11-30')
  expect(currentMonth).toMatchObject({ range: { from: '2026-11-01', to: '2026-11-30' } })

  const lastMonth = parsed(await h.call('avenlo_companion_life', { action: 'get', date: '9999-12-12', period: 'monthly' }))
  expect(overview).toHaveBeenLastCalledWith('9999-12-30')
  expect(lastMonth).toMatchObject({ range: { from: '9999-12-01', to: '9999-12-31' }, diary: { count: 1 }, dayplans: { count: 1 } })
  expect(JSON.stringify(lastMonth)).toContain('历法末日日程')
  expect(h.publications()).toBe(0)
})

it('paginates visible records after filtering and rejects invalid queries or read-only fields on writes', async () => {
  const h = await fixture()
  for (const text of ['一号', '二号', '三号']) await h.store.applyLife({ kind: 'diary', date, text }, { human: true }, signal())
  await h.store.applyLife({ kind: 'diary', date, text: '私有会话' }, { human: false, sessionId: h.b.session.id }, signal())
  const first = parsed(await h.call('avenlo_companion_life', { action: 'get', date, offset: 0, limit: 2 }))
  const second = parsed(await h.call('avenlo_companion_life', { action: 'get', date, offset: 2, limit: 2 }))
  expect(first).toMatchObject({ diary: { count: 3, offset: 0, limit: 2, hasMore: true, nextOffset: 2 } })
  expect(second).toMatchObject({ diary: { count: 3, offset: 2, limit: 2, hasMore: false } })
  const firstText = JSON.stringify(first), secondText = JSON.stringify(second)
  expect(firstText + secondText).not.toContain('私有会话')
  for (const text of ['一号', '二号', '三号']) expect(Number(firstText.includes(text)) + Number(secondText.includes(text))).toBe(1)
  expect((await h.call('avenlo_companion_life', { action: 'get', date, limit: 1 })).isError).toBe(false)
  expect((await h.call('avenlo_companion_life', { action: 'get', date, limit: 20 })).isError).toBe(false)
  for (const query of [
    { date: '2025-02-29' }, { date: '../secret' }, { period: 'yearly' },
    { offset: -1 }, { offset: 1.5 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 21 }, { limit: 1.5 },
    { itemOffset: 0 }, { itemLimit: 1 }, { date, period: 'weekly', itemOffset: 0 },
    { date, itemOffset: -1 }, { date, itemOffset: 0.5 }, { date, itemLimit: 0 }, { date, itemLimit: 21 },
    { command: { kind: 'promise', text: 'x' } }, { request_id: 'forged' },
  ]) expect((await h.call('avenlo_companion_life', { action: 'get', ...query })).isError, JSON.stringify(query)).toBe(true)
  // Lossless entry normalization omits optional non-nullable null fields, matching the omitted query.
  const defaultQuery = parsed(await h.call('avenlo_companion_life', { action: 'get' }))
  for (const query of [{ date: null }, { period: null }, { offset: null }, { limit: null }]) {
    expect(parsed(await h.call('avenlo_companion_life', { action: 'get', ...query })), JSON.stringify(query)).toEqual(defaultQuery)
  }
  for (const query of [{ date }, { period: 'daily' }, { offset: 0 }, { limit: 1 }, { itemOffset: 0 }, { itemLimit: 1 }]) {
    const result = await h.send('avenlo_companion_life', { action: 'write', ...query, command: { kind: 'diary', date, text: '不得写入' } })
    expect(result.isError, JSON.stringify(query)).toBe(true)
  }
  expect((await h.reopen()).lifeOverview(date).diary).toHaveLength(4)
  expect(h.publications()).toBe(0)
})

it('reads subsequent day-plan items through the registered model tool', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'dayplan', date, title: '分页计划', mood: '', items: [
    { ...item, activity: '第一页', start: '00:00', end: '12:00' },
    { ...item, activity: '第二页', start: '12:00', end: '24:00' },
  ] }, { human: true }, signal())
  const first = parsed(await h.call('avenlo_companion_life', { action: 'get', date, itemOffset: 0, itemLimit: 1 }))
  const second = parsed(await h.call('avenlo_companion_life', { action: 'get', date, period: 'daily', itemOffset: 1, itemLimit: 1 }))
  expect(JSON.stringify(first)).toContain('第一页')
  expect(JSON.stringify(first)).not.toContain('第二页')
  expect(JSON.stringify(second)).toContain('第二页')
  expect(JSON.stringify(second)).not.toContain('第一页')
  expect(h.publications()).toBe(0)
})

it('rejects forged privileges, invalid kinds, credentials and disabled feature writes without publication', async () => {
  const h = await fixture()
  for (const args of [
    { action: 'write', command: { kind: 'settings', settings: { diaryEnabled: false } } },
    { action: 'write', command: { kind: 'diary', date, text: '伪造', human: true } },
    { action: 'write', command: { kind: 'diary', date, text: '伪造', source: 'owner-ui' } },
    { action: 'write', command: { kind: 'diary', date, text: '伪造', expected: {} } },
    { action: 'write', command: { kind: 'diary', date, text: '伪造', approvedOverwrite: true } },
    { action: 'write', approvedOverwrite: true, command: { kind: 'diary', date, text: '伪造' } },
    { action: 'write', request_id: 'invented', command: { kind: 'diary', date, text: '伪造' } },
    { action: 'write', command: { kind: 'diary', date, text: '密码：synthetic-secret' } },
  ]) expect((await h.call('avenlo_companion_life', args)).isError).toBe(true)
  await h.store.applyLife({ kind: 'settings', settings: { diaryEnabled: false, reviewEnabled: false, promiseEnabled: false, scheduleEnabled: false, dayplanEnabled: false } }, { human: true }, signal())
  for (const command of [
    { kind: 'diary', date, text: '关闭后日记' }, { kind: 'review', date, period: 'daily', text: '关闭后复盘' },
    { kind: 'promise', text: '关闭后承诺' }, { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '' },
    { kind: 'dayplan', date, title: '', mood: '', items: [item] },
  ]) expect((await h.call('avenlo_companion_life', { action: 'write', command })).isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)
})

it('keeps model edits within their source and permits editing a full-length visible diary entry', async () => {
  const h = await fixture(), longText = '角色日记'.repeat(200)
  expect((await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: longText } })).isError).not.toBe(true)
  await h.store.applyLife({ kind: 'diary', date, text: '主人私有日记' }, { human: true }, signal())
  await h.store.applyLife({ kind: 'promise', text: '主人承诺' }, { human: true }, signal())
  const before = h.store.lifeOverview(date)
  const owned = before.diary.find(entry => entry.source === h.a.session.id)!
  const human = before.diary.find(entry => entry.source === 'owner-ui')!
  const ownerPromise = before.promises.find(entry => entry.source === 'owner-ui')!
  const view = JSON.stringify(parsed(await h.call('avenlo_companion_life', { action: 'get' })))
  expect(view).toContain(longText)
  const edit = { kind: 'diary-edit', id: owned.id, date, expectedText: longText, text: '已编辑的模拟记录' }
  expect((await h.send('avenlo_companion_life', { action: 'write', command: edit })).isError).not.toBe(true)
  expect((await h.call('avenlo_companion_life', { action: 'write', command: { ...edit, id: human.id, expectedText: human.text } })).isError).toBe(true)
  // AI model tools cannot mutate or delete promises; only human UI clicks can settle/remove promises
  expect((await h.call('avenlo_companion_life', { action: 'write', command: { kind: 'promise-status', id: ownerPromise.id, status: 'done' } })).isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).promises.find(entry => entry.id === ownerPromise.id)?.status).toBe('pending')
  expect((await h.call('avenlo_companion_life', { action: 'write', command: { kind: 'promise-remove', id: ownerPromise.id } })).isError).toBe(true)
  const after = (await h.reopen()).lifeOverview(date)
  expect(after.diary.find(entry => entry.id === owned.id)?.text).toBe('已编辑的模拟记录')
  expect(after.diary.find(entry => entry.id === human.id)?.text).toBe('主人私有日记')
  expect(after.promises.find(entry => entry.id === ownerPromise.id)?.status).toBe('pending')
  expect(h.publications()).toBe(2)
})

it('allows a simulated first-person role report without weakening growth fact rejection', async () => {
  const h = await fixture()
  const text = '我今天生病了'
  const saved = await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text } })
  expect(saved.isError, JSON.stringify(saved.content)).not.toBe(true)
  expect(JSON.parse(saved.content.map(block => block.type === 'text' ? block.text : '').join('')))
    .toMatchObject({ saved: true, simulated: true, nature: 'role-self-report', truth: 'simulation_not_user_fact_or_real_experience' })
  expect((await h.reopen()).lifeOverview(date).diary[0]?.text).toBe(text)
  const result = await h.send('avenlo_companion_life', { action: 'get' })
  expect(result.isError).not.toBe(true)
  const view = JSON.parse(result.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>
  expect(JSON.stringify(view)).toContain(text)
  expect(view).toMatchObject({ simulated: true, nature: 'role-self-report', diary: { count: 1, more: false } })
  expect(() =>{  checkGrowthRetention([], text) }).toThrow()
  expect(() =>{  checkGrowthRetention([], '用户今天生病了') }).toThrow()
})

it.each([
  'ghp_0123456789abcdefghijklmnopqrstuvwxyz',
  `github_pat_${'a'.repeat(50)}_${'b'.repeat(20)}`,
  `sk-proj-${'a'.repeat(30)}`,
  `AKIA${'A'.repeat(16)}`,
  '密码：synthetic-password', '身份证号码：123456789012345678', '银行卡号：1234567890123456',
])('rejects a model-created credential or identification pattern without returning its contents', async (secret) => {
  const h = await fixture()
  const result = await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: secret } })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).not.toContain(secret)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)
})

it('rejects a credential split across role fields without committing a partial schedule', async () => {
  const h = await fixture()
  const command = { kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '密码：', blocks: [{ start: 9, end: 10, text: 'synthetic-secret' }] }
  const result = await h.send('avenlo_companion_life', { action: 'write', command })
  expect(result.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).schedule.source).toBeUndefined()
  expect(h.publications()).toBe(0)
})

it('reports scoped omissions for credentials in persisted owner content without exposing their text', async () => {
  const h = await fixture(), directory = join(h.root, 'legacy-secrets')
  await mkdir(directory)
  const dbPath = join(directory, 'avenlo-core.sqlite')
  writeRawKv(dbPath, 'life_settings', JSON.stringify(defaultLifeSettings()))
  const oldStore = await CompanionStore.open(dbPath)
  await oldStore.applyLife({ kind: 'diary', date, text: '我今天生病了' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'diary', date, text: 'DIARY_SECRET' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'diary', date, text: 'OTHER_SECRET' }, { human: false, sessionId: h.b.session.id }, signal())
  await oldStore.applyLife({ kind: 'review', date, period: 'daily', text: '我今天生病了' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'review', date, period: 'weekly', text: 'REVIEW_SECRET' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'promise', text: 'PROMISE_SECRET' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: 'SCHEDULE_SECRET' }, { human: true }, signal())
  await oldStore.applyLife({ kind: 'dayplan', date, title: 'PLAN_SECRET', mood: '', items: [item] }, { human: true }, signal())
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((_db, prepare) => {
      for (const [oldStr, newStr] of [['DIARY_SECRET', `ghp_${'a'.repeat(36)}`], ['OTHER_SECRET', `ghp_${'b'.repeat(36)}`]] as const) {
        prepare('UPDATE companion_diary SET payload_json = replace(payload_json, ?, ?)').run(oldStr, newStr)
      }
      prepare('UPDATE companion_reviews SET payload_json = replace(payload_json, ?, ?)').run('REVIEW_SECRET', `github_pat_${'c'.repeat(50)}`)
      prepare("UPDATE commitments SET text = replace(text, ?, ?) WHERE kind = 'promise'").run('PROMISE_SECRET', '密码：synthetic-password')
      prepare("UPDATE companion_kv SET value_json = replace(value_json, ?, ?) WHERE key = 'schedule'").run('SCHEDULE_SECRET', `sk-proj-${'d'.repeat(30)}`)
      prepare('UPDATE companion_dayplans SET payload_json = replace(payload_json, ?, ?)').run('PLAN_SECRET', `AKIA${'A'.repeat(16)}`)
    })
  } finally {
    db.close()
  }
  const reopened = await CompanionStore.open(dbPath)
  const legacyAgent = await h.loop.create(SessionId('legacy-credentials-root'), { provider: 'mock', model: 'mock' })
  const dispose = registerLifestyleTools(legacyAgent.ctx, legacyAgent, reopened, () => {}, h.lifetime.signal)
  const view = parsed(await h.call('avenlo_companion_life', { action: 'get' }, legacyAgent))
  const text = JSON.stringify(view)
  expect(text).toContain('我今天生病了')
  expect(text).not.toContain('ghp_'); expect(text).not.toContain('github_pat_'); expect(text).not.toContain('synthetic-password')
  expect(text).not.toContain('sk-proj-'); expect(text).not.toContain('AKIA')
  expect(view).toMatchObject({ simulated: true, nature: 'role-self-report', diary: { count: 1 }, reviews: { count: 1 },
    omitted: { count: 5, reason: 'credential_or_id_pattern', diary: 1, reviews: 1, promises: 1, schedule: 1, today: 1, tomorrow: 0 } })
  dispose()
})

it('honors an explicit same-turn request not to save even for a harmless role draft', async () => {
  const h = await fixture()
  const result = await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: '一段模拟日记' } }, h.a, '这次不要保存')
  expect(result.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
})

it('does not accept arbitrary body data or act while the owner has disabled the simulation', async () => {
  const h = await fixture()
  const before = h.store.bodyOverview('2026-11', date)
  for (const args of [
    { action: 'annoy', delta: { anger: 1 } }, { action: 'comfort', config: { enabled: true } },
    { action: 'get', health: '用户病情' }, { action: 'ate' },
  ]) expect((await h.call('avenlo_companion_body', args)).isError).toBe(true)
  await h.store.updateBody({ enabled: false }, signal())
  expect(parsed(await h.call('avenlo_companion_body', { action: 'get' }))).toMatchObject({ simulated: true, enabled: false })
  expect((await h.send('avenlo_companion_body', { action: 'annoy' })).isError).toBe(true)
  const after = (await h.reopen()).bodyOverview('2026-11', date)
  expect(after.state).toEqual(before.state)
  expect(h.publications()).toBe(0)
})

it('returns the current body date, capture time and all valid notes for both reads and actions', async () => {
  const h = await fixture()
  await h.store.updateBody({ note: '需要休息', alwaysPrompt: '表达时放慢', extraPrompt: '今天想安静' }, signal())
  const capturedAt = new Date(2026, 10, 13, 10).toISOString()
  const physical: unknown = expect.any(Object), list: unknown = expect.any(Array)
  const expected = { simulated: true, enabled: true, day: '2026-11-13', month: '2026-11', capturedAt,
    config: { note: '需要休息', alwaysPrompt: '表达时放慢', extraPrompt: '今天想安静' },
    omitted: { count: 0 }, physical, state: list, neurotransmitters: list }
  expect(parsed(await h.call('avenlo_companion_body', { action: 'get' }))).toMatchObject(expected)
  const acted = await h.send('avenlo_companion_body', { action: 'comfort' })
  expect(acted.isError).not.toBe(true)
  const payload = JSON.parse(acted.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>
  expect(payload).toMatchObject({
    ...expected,
    saved: true,
    outcome: { action: 'comfort', moodLabelBefore: '平静', moodLabelAfter: '暖洋洋', intimacyDelta: 2, saturated: false },
  })
  vi.mocked(Date.now).mockReturnValue(new Date(2026, 10, 14, 10).getTime())
  expect(parsed(await h.call('avenlo_companion_body', { action: 'get' }))).toMatchObject({
    day: '2026-11-14', month: '2026-11', capturedAt: new Date(2026, 10, 14, 10).toISOString(),
    config: { note: '需要休息', alwaysPrompt: '表达时放慢', extraPrompt: '' },
  })
  expect(h.publications()).toBe(1)
})

it('omits unsafe persisted body notes on reads and actions without exposing their contents', async () => {
  const h = await fixture(), directory = join(h.root, 'legacy-body-secrets')
  const dbPath = join(directory, 'avenlo-core.sqlite')
  const oldStore = await CompanionStore.open(dbPath)
  await oldStore.updateBody({ note: 'NOTE_MARKER', alwaysPrompt: 'ALWAYS_MARKER', extraPrompt: 'EXTRA_MARKER' }, signal())
  const raw = readKvSnapshot(dbPath, ['body'])[0]!
  writeRawKv(
    dbPath,
    'body',
    raw.replace('NOTE_MARKER', `ghp_${'a'.repeat(36)}`)
      .replace('ALWAYS_MARKER', `sk-proj-${'b'.repeat(30)}`)
      .replace('EXTRA_MARKER', '密码：synthetic-password'),
  )
  const reopened = await CompanionStore.open(dbPath)
  const legacyAgent = await h.loop.create(SessionId('legacy-body-root'), { provider: 'mock', model: 'mock' })
  await reopened.attachSession(legacyAgent.session.id)
  const dispose = registerLifestyleTools(legacyAgent.ctx, legacyAgent, reopened, () => {}, h.lifetime.signal)
  const result = parsed(await h.call('avenlo_companion_body', { action: 'get' }, legacyAgent))
  const text = JSON.stringify(result)
  expect(text).not.toContain('ghp_'); expect(text).not.toContain('sk-proj-'); expect(text).not.toContain('synthetic-password')
  expect(result).toMatchObject({ omitted: { count: 3, note: true, alwaysPrompt: true, extraPrompt: true } })
  const acted = await h.send('avenlo_companion_body', { action: 'comfort' }, legacyAgent)
  expect(acted.isError).not.toBe(true)
  expect(JSON.stringify(acted.content)).not.toContain('synthetic-password')
  expect(JSON.stringify(acted.content)).not.toContain('ghp_')
  dispose()
})

it('persists all supported simulated life operations through the model loop and keeps promise settlement human-only', async () => {
  const h = await fixture()
  const write = async (command: object) => {
    const result = await h.send('avenlo_companion_life', { action: 'write', command })
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    expect(JSON.stringify(result.content)).toContain('saved')
  }
  await write({ kind: 'promise', text: '角色答应下次继续读书' })
  const created = h.store.lifeOverview(date).promises[0]!
  expect(created).toMatchObject({ conversation: '', source: 'desktop_owner_chat', status: 'pending' })
  // Cross-session visibility: another root session reads the AI-created promise via get
  expect(JSON.stringify(parsed(await h.call('avenlo_companion_life', { action: 'get' }, h.b)))).toContain('角色答应下次继续读书')
  // AI cannot settle or remove promises through the model tool
  expect((await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'promise-status', id: created.id, status: 'done' } })).isError).toBe(true)
  expect((await h.send('avenlo_companion_life', { action: 'write', command: { kind: 'promise-remove', id: created.id } })).isError).toBe(true)
  // Human owner can mark done, undo to pending, and remove
  await h.store.applyLife({ kind: 'promise-status', id: created.id, status: 'done' }, { human: true }, signal())
  expect((await h.reopen()).lifeOverview(date).promises[0]!.status).toBe('done')
  await h.store.applyLife({ kind: 'promise-status', id: created.id, status: 'pending' } as never, { human: true }, signal())
  expect((await h.reopen()).lifeOverview(date).promises[0]!.status).toBe('pending')
  await h.store.applyLife({ kind: 'promise-remove', id: created.id }, { human: true }, signal())
  await write({ kind: 'review', date, period: 'daily', text: '模拟复盘' })
  await write({ kind: 'schedule', wakeHour: 8, sleepHour: 23, note: '角色作息' })
  await write({ kind: 'dayplan', date, title: '角色日程', mood: '平静', items: [item] })
  const reopened = await h.reopen(), view = reopened.lifeOverview(date)
  expect(view.promises).toEqual([])
  const turn: unknown = expect.any(Number)
  expect(view.reviews[0]).toMatchObject({ text: '模拟复盘', meta: { source: h.a.session.id, turn } })
  expect(view.schedule).toMatchObject({ note: '角色作息', source: h.a.session.id })
  expect(view.today).toMatchObject({ title: '角色日程', source: h.a.session.id })
  expect(h.publications()).toBe(4)
})

it('does not treat a Session named owner-ui as the reserved human source', async () => {
  const h = await fixture()
  const alias = await h.loop.create(SessionId('owner-ui'), { provider: 'mock', model: 'mock' })
  const dispose = registerLifestyleTools(alias.ctx, alias, h.store, () => {}, h.lifetime.signal)
  expect((await h.call('avenlo_companion_life', { action: 'get' }, alias)).isError).toBe(true)
  expect((await h.call('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: '伪装' } }, alias)).isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  dispose()
})

it('denies child, foreign, disposed and canceled executions including direct calls to the definition', async () => {
  const h = await fixture()
  const definition = h.a.ctx.tools.get('avenlo_companion_life', h.a)!
  expect(definition).toBeDefined()
  const child = await h.ctx.agents.create({ sessionId: SessionId('life-child'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: h.a.session.id } })
  const direct = (agent: Agent, abort = signal()) => {
    const callId = ToolCallId('direct-execution')
    const exec: ToolRunContext = { name: 'avenlo_companion_life', callId, rootCallId: callId, token: Symbol('direct') as ToolExecutionToken,
      arguments: { action: 'get' }, agent, signal: abort, deferContext() {}, concludeTurn() {} }
    return definition.execute({ action: 'get' }, exec)
  }
  await expect(direct(child.agent)).rejects.toThrow()
  await expect(direct(h.b)).rejects.toThrow()
  const aborted = new AbortController(); aborted.abort()
  await expect(direct(h.a, aborted.signal)).rejects.toThrow()
  await child.dispose()
  h.lifetime.abort()
  await expect(direct(h.a)).rejects.toThrow()
  expect(h.publications()).toBe(0)
})

it('allows verified non-isolated root sessions to update owner dayplans and enforces single-use UI tickets when requested', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'dayplan', date, title: '主人原计划', mood: '', items: [item] }, { human: true }, signal())
  const command = { kind: 'dayplan', date, title: '模型已获准计划', mood: '', items: [item] }
  expect((await h.call('avenlo_companion_life', { action: 'write', command })).isError).not.toBe(true)
  h.adapter.next = (request) => {
    const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'avenlo-companion-generation')
    if (user?.source?.kind !== 'avenlo-companion-generation') throw new Error('missing UI request')
    return { name: 'avenlo_companion_life', arguments: { action: 'write', request_id: user.source.requestId, command } }
  }
  const receipt = await h.bridge.enqueue(h.a, 'dayplan', date, signal())
  expect(receipt.queued).toBe(true)
  await h.a.whenIdle()
  const event = h.a.session.snapshotEvents().findLast(entry => entry.type === 'tool/result')
  expect(event?.type === 'tool/result' && event.data.message.isError).not.toBe(true)
  expect((await h.reopen()).lifeOverview(date).today).toMatchObject({ title: '模型已获准计划', source: h.a.session.id })
  expect(h.publications()).toBe(2)
  expect((await h.call('avenlo_companion_life', { action: 'write', request_id: receipt.requestId, command })).isError).toBe(true)
})

it('requires the UI ticket for the generated target before and after its one permitted write', async () => {
  const h = await fixture()
  h.adapter.onRequest = (request, index) => {
    const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'avenlo-companion-generation')
    if (user?.source?.kind !== 'avenlo-companion-generation') throw new Error('missing UI request')
    const command = { kind: 'dayplan', date, title: index === 1 ? '持票保存' : '无票覆盖', mood: '', items: [item] }
    if (index > 2) return undefined
    return { name: 'avenlo_companion_life', arguments: { action: 'write', ...index === 1 ? { request_id: user.source.requestId } : {}, command } }
  }
  await h.bridge.enqueue(h.a, 'dayplan', date, signal())
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results).toHaveLength(3)
  expect(results.map(event => event.data.message.isError === true)).toEqual([true, false, true])
  expect((await h.reopen()).lifeOverview(date).today).toMatchObject({ title: '持票保存', source: h.a.session.id })
  expect(h.publications()).toBe(1)
})

it('does not write a diary when a style trial alone calls the life tool without a ticket', async () => {
  const h = await fixture()
  h.adapter.next = () => ({ name: 'avenlo_companion_life', arguments: { action: 'write', command: { kind: 'diary', date, text: '试说不应保存' } } })
  submitLegacyTrial(h.a)
  await h.a.whenIdle()
  const result = h.a.session.snapshotEvents().findLast(event => event.type === 'tool/result')
  expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)
})

it('accepts a separate user instruction to save a diary during a trial turn', async () => {
  const h = await fixture()
  h.adapter.onRequest = (_request, index) => {
    if (index === 0) {
      h.a.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请另外保存一条模拟日记：一起读书。' }] }))
      return { name: 'avenlo_companion_life', arguments: { action: 'get' } }
    }
    if (index === 1) return { name: 'avenlo_companion_life', arguments: { action: 'write', command: { kind: 'diary', date, text: '一起读书。' } } }
    return undefined
  }
  submitLegacyTrial(h.a)
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results).toHaveLength(2)
  expect(results[1]?.data.message.isError).not.toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toMatchObject([{ text: '一起读书。' }])
  expect(h.publications()).toBe(1)
  expect(h.a.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
})

it('keeps trial writes denied when an unrelated user message joins the turn', async () => {
  const h = await fixture()
  h.adapter.onRequest = (_request, index) => {
    if (index === 0) {
      h.a.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '今天的天气如何？' }] }))
      return { name: 'avenlo_companion_life', arguments: { action: 'get' } }
    }
    if (index === 1) return { name: 'avenlo_companion_life', arguments: { action: 'write', command: { kind: 'diary', date, text: '不可保存' } } }
    return undefined
  }
  submitLegacyTrial(h.a)
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results[1]?.data.message.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)
})

it.each([
  { instruction: '添加承诺：周一浇花', operation: 'promise-remove' },
  { instruction: '添加承诺：周一浇花', operation: 'done' },
  { instruction: '添加承诺：周一浇花', operation: 'missed' },
  { instruction: '添加一条模拟日记：一起读书', operation: 'diary-edit' },
  { instruction: '完成承诺：现有承诺', operation: 'missed' },
  { instruction: '标记承诺为未完成：现有承诺', operation: 'done' },
  { instruction: '添加承诺：周一浇花\n下面是引用示例：\n删除承诺：现有承诺', operation: 'promise-remove' },
  { instruction: '请解释下列参考文字，不执行：\n删除承诺：现有承诺', operation: 'promise-remove' },
  { instruction: '添加承诺：周一浇花\n编辑日记：参考示例', operation: 'diary-edit' },
] as const)('does not let "$instruction" authorize $operation in a trial turn', async ({ instruction, operation }) => {
  const h = await fixture()
  const actor = { human: false, sessionId: h.a.session.id } as const
  await h.store.applyLife({ kind: 'promise', text: '现有承诺：周日散步' }, actor, signal())
  await h.store.applyLife({ kind: 'diary', date, text: '现有日记' }, actor, signal())
  const before = h.store.lifeOverview(date), promise = before.promises[0]!, diary = before.diary[0]!
  const command = operation === 'promise-remove' ? { kind: operation, id: promise.id }
    : operation === 'diary-edit' ? { kind: operation, id: diary.id, date, text: '错误编辑', expectedText: diary.text }
      : { kind: 'promise-status', id: promise.id, status: operation }
  h.adapter.onRequest = (_request, index) => {
    if (index === 0) {
      h.a.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: instruction }] }))
      return { name: 'avenlo_companion_life', arguments: { action: 'get' } }
    }
    if (index === 1) return { name: 'avenlo_companion_life', arguments: { action: 'write', command } }
    return undefined
  }
  submitLegacyTrial(h.a)
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results[1]?.data.message.isError).toBe(true)
  const after = (await h.reopen()).lifeOverview(date)
  expect(after.promises).toEqual(before.promises)
  expect(after.diary).toEqual(before.diary)
  expect(h.publications()).toBe(0)
})

it.each([
  { instruction: '添加承诺：周一浇花', operation: 'promise' },
  { instruction: '编辑日记：现有日记', operation: 'diary-edit' },
] as const)('accepts a matching independent $operation instruction during a trial', async ({ instruction, operation }) => {
  const h = await fixture()
  const actor = { human: false, sessionId: h.a.session.id } as const
  await h.store.applyLife({ kind: 'promise', text: '现有承诺' }, actor, signal())
  await h.store.applyLife({ kind: 'diary', date, text: '现有日记' }, actor, signal())
  const before = h.store.lifeOverview(date), diary = before.diary[0]!
  const command = operation === 'promise'
    ? { kind: operation, text: '周一浇花' }
    : { kind: operation, id: diary.id, date, text: '独立指令已编辑', expectedText: diary.text }
  h.adapter.onRequest = (_request, index) => {
    if (index === 0) {
      h.a.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: instruction }] }))
      return { name: 'avenlo_companion_life', arguments: { action: 'get' } }
    }
    if (index === 1) return { name: 'avenlo_companion_life', arguments: { action: 'write', command } }
    return undefined
  }
  submitLegacyTrial(h.a)
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results[1]?.data.message.isError).not.toBe(true)
  const after = (await h.reopen()).lifeOverview(date)
  if (operation === 'promise') expect(after.promises.some(item => item.text === '周一浇花')).toBe(true)
  else expect(after.diary[0]?.text).toBe('独立指令已编辑')
  expect(h.publications()).toBe(1)
})

it('keeps a generation target protected when an independent save instruction joins the turn', async () => {
  const h = await fixture()
  h.adapter.onRequest = (_request, index) => {
    if (index === 0) {
      h.a.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请另外保存一条模拟日记。' }] }))
      return { name: 'avenlo_companion_life', arguments: { action: 'get' } }
    }
    if (index === 1) return { name: 'avenlo_companion_life', arguments: { action: 'write', command: { kind: 'diary', date, text: '目标仍需票据' } } }
    return undefined
  }
  await h.bridge.enqueue(h.a, 'diary', date, signal())
  await h.a.whenIdle()
  const results = h.a.session.snapshotEvents().filter(event => event.type === 'tool/result')
  expect(results[1]?.data.message.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)
})

it('rejects a generation ticket with an unrecorded callId or a recorded root call from a different turn', async () => {
  const h = await fixture()
  await h.send('avenlo_companion_life', { action: 'get' })
  const old = h.a.session.snapshotEvents().findLast(event => event.type === 'tool/call')
  if (old?.type !== 'tool/call') throw new Error('missing earlier root call')
  await h.store.applyLife({ kind: 'dayplan', date, title: '主人计划', mood: '', items: [item] }, { human: true }, signal())
  vi.spyOn(h.a, 'followup').mockImplementation((message) =>{  h.a.inbox.append('next-turn', message) })
  const receipt = await h.bridge.enqueue(h.a, 'dayplan', date, signal())
  h.loop.claim(h.a, 'next-turn', old.data.turn + 1)
  const args = { action: 'write', request_id: receipt.requestId, command: { kind: 'dayplan', date, title: '不应写入', mood: '', items: [item] } }
  const invoke = (rootCallId: ToolCallId) => executeToolViaPipeline(h.ctx, { name: 'avenlo_companion_life', arguments: args,
    callId: ToolCallId(`nested-${rootCallId}`), rootCallId, agent: h.a, signal: signal() })
  expect((await invoke(ToolCallId('forged-unrecorded'))).isError).toBe(true)
  expect((await invoke(old.data.callId)).isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).today?.title).toBe('主人计划')
  expect(h.publications()).toBe(0)
})

it('accepts a real same-turn nested call using the root carrier callId', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'dayplan', date, title: '主人计划', mood: '', items: [item] }, { human: true }, signal())
  const outer = defineTool({
    name: 'synthetic_nested_carrier', description: '测试一个转发根调用身份的嵌套执行。',
    parameters: { request_id: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.result }] },
    async execute(args, exec) {
      const result = await executeToolViaPipeline(h.ctx, { name: 'avenlo_companion_life', callId: ToolCallId('nested-life'), rootCallId: exec.rootCallId,
        parent: { token: exec.token, host: undefined }, signal: exec.signal, ...exec.agent === undefined ? {} : { agent: exec.agent },
        arguments: { action: 'write', request_id: args.request_id, command: { kind: 'dayplan', date, title: '嵌套调用已保存', mood: '', items: [item] } } })
      if (result.isError) throw new Error(`nested call refused: ${JSON.stringify(result.content)}`)
      return { result: 'saved' }
    },
  })
  const dispose = h.a.ctx.tools.register(outer)
  h.adapter.next = (request) => {
    const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'avenlo-companion-generation')
    if (user?.source?.kind !== 'avenlo-companion-generation') throw new Error('missing UI request')
    return { name: 'synthetic_nested_carrier', arguments: { request_id: user.source.requestId } }
  }
  await h.bridge.enqueue(h.a, 'dayplan', date, signal())
  await h.a.whenIdle()
  const call = h.a.session.snapshotEvents().findLast(event => event.type === 'tool/call')
  const result = h.a.session.snapshotEvents().findLast(event => event.type === 'tool/result')
  expect(call?.type === 'tool/call' && call.data.name).toBe('synthetic_nested_carrier')
  expect(result?.type === 'tool/result' && result.data.message.isError, JSON.stringify(result)).not.toBe(true)
  expect((await h.reopen()).lifeOverview(date).today?.title).toBe('嵌套调用已保存')
  expect(h.publications()).toBe(1)
  dispose()
})

it('rejects a UI-authorized overwrite when SQLite changes after authorization but before applyLife commits', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'dayplan', date, title: '主人原计划', mood: '', items: [item] }, { human: true }, signal())
  const original = h.store.lifeOverview(date).today!
  const apply = h.store.applyLife.bind(h.store)
  vi.spyOn(h.store, 'applyLife').mockImplementation((...args) => {
    const db = openCompanionCoreDb(h.path)
    try {
      db.withImmediateTx((_db, prepare) => {
        prepare('UPDATE companion_dayplans SET payload_json = ? WHERE date = ?').run(JSON.stringify({ ...original, title: '等待期间主人修改' }), date)
      })
    } finally {
      db.close()
    }
    return apply(...args)
  })
  h.adapter.next = (request) => {
    const user = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'avenlo-companion-generation')
    if (user?.source?.kind !== 'avenlo-companion-generation') throw new Error('missing UI request')
    return { name: 'avenlo_companion_life', arguments: { action: 'write', request_id: user.source.requestId,
      command: { kind: 'dayplan', date, title: '不应覆盖', mood: '', items: [item] } } }
  }
  await h.bridge.enqueue(h.a, 'dayplan', date, signal())
  await h.a.whenIdle()
  const result = h.a.session.snapshotEvents().findLast(entry => entry.type === 'tool/result')
  expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).today?.title).toBe('等待期间主人修改')
  expect(h.publications()).toBe(0)
})

it('does not publish or commit when canceled before the Store transaction runs', async () => {
  const h = await fixture()
  await h.store.applyLife({ kind: 'diary', date, text: '原始' }, { human: true }, signal())
  const abort = new AbortController()
  abort.abort()
  const result = await h.call('avenlo_companion_life', { action: 'write', command: { kind: 'diary', date, text: '不应保存' } }, h.a, abort.signal)
  expect(result.isError).toBe(true)
  expect((await h.reopen()).lifeOverview(date).diary.map(entry => entry.text)).toEqual(['原始'])
  expect(h.publications()).toBe(0)
})

it('shares one owner todo store between the companion service and model tool', async () => {
  const h = await fixture()
  const todos = resolvePersonalTodoService(h.ctx, h.store.coreDb(), 'lifestyle-runtime-test')
  h.ctx.reflect.provide('avenloPetTodos', todos)
  h.unregisterB()
  registerCompanionTools(h.b.ctx, h.b, h.store, () => {}, h.lifetime.signal, h.bridge)
  const sig = new AbortController().signal
  expect(h.ctx.tools.get('avenlo_companion_todo', h.b)).toBeDefined()
  const added = parsed(await h.call('avenlo_companion_todo', { action: 'add', text: '工具新增' }, h.b))
  expect(added).toMatchObject({ text: '工具新增', done: false, dueAt: null })
  const listTodos = () => listPersonalTodosOp(h.ctx, h.store.coreDb(), sig)
  expect(await listTodos()).toMatchObject([{ text: '工具新增', done: false }])
  const existing = (await listTodos())[0]!
  expect((await h.call('avenlo_companion_todo', { action: 'update', id: existing.id, done: true }, h.b)).isError).toBe(true)
  expect((await h.call('avenlo_companion_todo', { action: 'update', id: existing.id, done: true, expected_updated_at: existing.updatedAt - 1 }, h.b)).isError).toBe(true)
  const updated = parsed(await h.call('avenlo_companion_todo', { action: 'update', id: existing.id, done: true, expected_updated_at: existing.updatedAt }, h.b))
  expect(updated).toMatchObject({ id: existing.id, done: true })
  expect((await listTodos())[0]?.done).toBe(true)
  const version = (await listTodos())[0]!.updatedAt
  expect((await h.call('avenlo_companion_todo', { action: 'remove', id: existing.id }, h.b)).isError).toBe(true)
  const removed = parsed(await h.call('avenlo_companion_todo', { action: 'remove', id: existing.id, expected_updated_at: version }, h.b))
  expect(removed).toEqual({ removed: 1 })
  expect(await listTodos()).toEqual([])
  expect((await h.call('avenlo_companion_todo', { action: 'remove', id: 'missing' }, h.b)).isError).toBe(true)
})

it('blocks life and body writes in active and pending plan mode while keeping reads available and permitting writes after exit', async () => {
  const h = await fixture()
  await h.ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
  h.ctx.planMode.set(h.a, true)

  expect(h.ctx.planMode.get(h.a).active).toBe(true)
  expect((await h.call('avenlo_companion_life', { action: 'get' })).isError).toBe(false)
  expect((await h.call('avenlo_companion_body', { action: 'get' })).isError).toBe(false)
  const blockedLifeActive = await h.call('avenlo_companion_life', {
    action: 'write',
    command: { kind: 'diary', date, text: '计划模式激活时不应写入' },
  })
  expect(blockedLifeActive.isError).toBe(true)
  expect(JSON.stringify(blockedLifeActive)).toMatch(/计划模式|plan mode/iu)
  const blockedBodyActive = await h.call('avenlo_companion_body', { action: 'comfort' })
  expect(blockedBodyActive.isError).toBe(true)
  expect(JSON.stringify(blockedBodyActive)).toMatch(/计划模式|plan mode/iu)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)

  // Pending plan mode (active: false, pending: true) must also fail closed on writes while allowing reads.
  h.ctx.planMode.set(h.a, false)
  expect(h.ctx.planMode.get(h.a).active).toBe(false)
  const pendingSpy = vi.spyOn(h.ctx.planMode, 'get').mockReturnValue({ active: false, pending: true })
  expect((await h.call('avenlo_companion_life', { action: 'get' })).isError).toBe(false)
  expect((await h.call('avenlo_companion_body', { action: 'get' })).isError).toBe(false)
  const blockedLifePending = await h.call('avenlo_companion_life', {
    action: 'write',
    command: { kind: 'diary', date, text: '计划模式待生效时不应写入' },
  })
  expect(blockedLifePending.isError).toBe(true)
  expect(JSON.stringify(blockedLifePending)).toMatch(/计划模式|plan mode/iu)
  const blockedBodyPending = await h.call('avenlo_companion_body', { action: 'comfort' })
  expect(blockedBodyPending.isError).toBe(true)
  expect(JSON.stringify(blockedBodyPending)).toMatch(/计划模式|plan mode/iu)
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
  expect(h.publications()).toBe(0)

  pendingSpy.mockRestore()
  expect(h.ctx.planMode.get(h.a).active).toBe(false)
  expect((await h.send('avenlo_companion_life', {
    action: 'write',
    command: { kind: 'diary', date, text: '退出计划模式后写入' },
  })).isError).not.toBe(true)
  expect((await h.send('avenlo_companion_body', { action: 'comfort' })).isError).not.toBe(true)
  expect(h.publications()).toBe(2)
})

it('blocks mutating companion profile, growth, mood, vitals, posture, and todo tools in active and pending plan mode while allowing reads', async () => {
  const h = await fixture()
  await h.ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
  const todos = resolvePersonalTodoService(h.ctx, h.store.coreDb(), 'plan-mode-companion-test')
  h.ctx.reflect.provide('avenloPetTodos', todos)
  h.unregisterB()
  registerCompanionTools(h.b.ctx, h.b, h.store, () => {}, h.lifetime.signal, h.bridge)
  const sig = signal()

  const assertBlockedForState = async (stateLabel: string) => {
    // Read-only companion tools remain permitted in plan mode.
    expect((await h.call('avenlo_companion_get', {}, h.b)).isError, `${stateLabel}: get`).toBe(false)
    expect((await h.call('avenlo_companion_todo', { action: 'list' }, h.b)).isError, `${stateLabel}: todo list`).toBe(false)

    // Mutating tools fail closed before any write or side effect.
    const profileRes = await h.call('avenlo_companion_profile_set', { name: '计划模式改名' }, h.b)
    expect(profileRes.isError, `${stateLabel}: profile_set`).toBe(true)
    expect(JSON.stringify(profileRes)).toMatch(/计划模式|plan mode/iu)

    const todoAddRes = await h.call('avenlo_companion_todo', { action: 'add', text: '计划模式待办' }, h.b)
    expect(todoAddRes.isError, `${stateLabel}: todo add`).toBe(true)
    expect(JSON.stringify(todoAddRes)).toMatch(/计划模式|plan mode/iu)

    const growthRes = await h.call('avenlo_companion_growth', { action: 'add', text: '计划模式成长' }, h.b)
    expect(growthRes.isError, `${stateLabel}: growth`).toBe(true)

    const moodRes = await h.call('avenlo_companion_mood', { reason: '计划模式心情', energy_delta: 0.1 }, h.b)
    expect(moodRes.isError, `${stateLabel}: mood`).toBe(true)

    const vitalsRes = await h.call('avenlo_companion_vitals', { event: 'drank' }, h.b)
    expect(vitalsRes.isError, `${stateLabel}: vitals`).toBe(true)

    const postureRes = await h.call('avenlo_companion_posture', { label: '严肃' }, h.b)
    expect(postureRes.isError, `${stateLabel}: posture`).toBe(true)

    expect(await listPersonalTodosOp(h.ctx, h.store.coreDb(), sig)).toEqual([])
  }

  // 1. Active plan mode (`active: true`)
  h.ctx.planMode.set(h.b, true)
  expect(h.ctx.planMode.get(h.b).active).toBe(true)
  await assertBlockedForState('active')

  // 2. Pending plan mode (`active: false, pending: true`)
  h.ctx.planMode.set(h.b, false)
  const pendingSpy = vi.spyOn(h.ctx.planMode, 'get').mockReturnValue({ active: false, pending: true })
  await assertBlockedForState('pending')
  pendingSpy.mockRestore()

  // 3. After exiting plan mode, writes succeed again.
  const added = parsed(await h.call('avenlo_companion_todo', { action: 'add', text: '退出后待办' }, h.b))
  expect(added).toMatchObject({ text: '退出后待办', done: false })
  expect(await listPersonalTodosOp(h.ctx, h.store.coreDb(), sig)).toMatchObject([{ text: '退出后待办' }])
})

it('rejects queued lifestyle generation at admission in active and pending plan mode', async () => {
  const h = await fixture()
  await h.ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
  h.ctx.planMode.set(h.a, true)
  const events = h.a.session.snapshotEvents()
  await expect(h.bridge.enqueue(h.a, 'diary', date, signal())).rejects.toThrow(/计划模式/u)
  expect(h.a.session.snapshotEvents()).toEqual(events)
  expect(h.a.inbox.nextTurn).toHaveLength(0)

  h.ctx.planMode.set(h.a, false)
  const eventsBeforePending = h.a.session.snapshotEvents()
  const pendingSpy = vi.spyOn(h.ctx.planMode, 'get').mockReturnValue({ active: false, pending: true })
  await expect(h.bridge.enqueue(h.a, 'diary', date, signal())).rejects.toThrow(/计划模式/u)
  expect(h.a.session.snapshotEvents()).toEqual(eventsBeforePending)
  expect(h.a.inbox.nextTurn).toHaveLength(0)
  pendingSpy.mockRestore()
})

it('blocks lifestyle writes when verified avenlo-pet or avenlo-voice turn inputs refuse retention or carry credentials', async () => {
  const h = await fixture()
  const verifiedPet = new Map<string, string>()
  const verifiedVoice = new Map<string, string>()
  h.ctx.provide('avenloPetPresence', {
    verifiedPetTextForMessage: (sid: string, msgId: string) => verifiedPet.get(`${sid}:${msgId}`),
    isVerifiedPetMessage: (sid: string, msgId: string) => verifiedPet.has(`${sid}:${msgId}`),
  })
  h.ctx.provide('avenloVoicePresence', {
    hasActiveCall: () => true,
    activeCallCount: () => 1,
    verifiedAsrTextForMessage: (sid: string, msgId: string) => verifiedVoice.get(`${sid}:${msgId}`),
  })

  const sendWithMessage = async (message: ReturnType<typeof createUserMessage>) => {
    h.adapter.next = () => ({ name: 'avenlo_companion_life', arguments: { action: 'write', command: { kind: 'diary', date, text: '普通日记正文' } } })
    h.a.followup(message)
    await h.a.whenIdle()
    const event = h.a.session.snapshotEvents().findLast(entry => entry.type === 'tool/result')
    if (event?.type !== 'tool/result') throw new Error('missing model tool result')
    return event.data.message
  }

  // 1. Verified avenlo-pet refusal blocks retention even when content is wrapped.
  const petRefusal = createUserMessage({
    source: { kind: 'avenlo-pet', sessionId: h.a.session.id, requestId: 'pet-refusal' } as never,
    content: [{ type: 'text', text: '[pet wrapper]' }],
  })
  verifiedPet.set(`${h.a.session.id}:${petRefusal.id}`, '这次不要保存')
  expect((await sendWithMessage(petRefusal)).isError).toBe(true)

  // 2. Verified avenlo-voice credential blocks retention even when content is sanitized wrapper.
  const voiceSecret = createUserMessage({
    source: { kind: 'avenlo-voice' },
    content: [{ type: 'text', text: '[voice wrapper]' }],
  })
  verifiedVoice.set(`${h.a.session.id}:${voiceSecret.id}`, '密码：synthetic-voice-secret')
  const voiceResult = await sendWithMessage(voiceSecret)
  expect(voiceResult.isError).toBe(true)
  expect(JSON.stringify(voiceResult.content)).not.toContain('synthetic-voice-secret')
  expect((await h.reopen()).lifeOverview(date).diary).toEqual([])
})
