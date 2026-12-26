import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { closeCoreDb } from '../src/core-db.ts'
import { MemoryStore } from '../src/store.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import type { MemoryId } from '../src/types.ts'
import { createChatRootAgent, executeSingleTool, getOwnerMemoryUi } from './memory-test-helpers.ts'

class Adapter extends LlmAdapter {
  requests = 0
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests++
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})
async function fixture(initialUser = true, seedDraft = false, seedStore?: (store: MemoryStore) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-source-gesture-'))
  disposers.push(async () => {
    closeCoreDb(join(directory, 'avenlo'))
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-source-gesture-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', directory)
  if (seedDraft || seedStore !== undefined) {
    const seed = await MemoryStore.open(join(directory, 'avenlo'))
    try {
      if (seedDraft) {
        await seed.propose({
          category: 'user_fact',
          text: '原会话留下的待批内容',
          source: { sessionId: SessionId('historical'), seqs: [1], detail: '合成的历史用户事件', nature: 'reported' },
        })
      }
      if (seedStore !== undefined) await seedStore(seed)
    } finally {
      seed.close()
    }
  }
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const questionFiber = await ctx.plugin(UserQuestions)
  let choice: string | undefined = '批准'
  let questions = 0
  const questionRequests: AskUserQuestionRequest[] = []
  ctx.on('user-questions/request', async (request) => {
    questions++
    questionRequests.push(request)
    return { answers: request.questions.map(question => ({ id: question.id, selected: choice === undefined ? [] : [choice] })) }
  })
  await ctx.plugin(memory)
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('source-owner'), { provider: 'mock', model: 'mock' })
  const send = async (text: string) => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  if (initialUser) await send('请记住：用户偏好绿茶')
  const call = (name: string, args: object) => executeSingleTool(ctx, { name, callId: ToolCallId('source-check'), arguments: args, agent, signal: new AbortController().signal })
  const reopen = () => MemoryStore.open(join(directory, 'avenlo'))
  return {
    directory, ctx, adapter, agent, loop, send, call, reopen, questionFiber, questionRequests,
    setChoice: (value: string | undefined) => { choice = value },
    questionCount: () => questions,
  }
}
const proposal = { category: 'user_fact', text: '用户偏好绿茶', detail: '用户在本会话的明确表述', nature: 'reported' }

it.each(['我喜欢茶', '我有一只猫', '我有一个想法'])('saves a harmless body from the memory book without a confirmation card: %s', async (text) => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  const result = await ui.remember(h.agent, text, 'user_fact', undefined, undefined, signal)
  expect(result).toHaveProperty('state', 'active'); expect(h.questionCount()).toBe(0)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id }).map(row => row.text)).toEqual([text])
  expect(h.adapter.requests).toBe(0)
})

it.each(['我有糖尿病', '我患有高血压'])('asks and preserves storage when the memory book cancels the actual health body: %s', async (text) => {
  for (const action of ['remember', 'correct'] as const) {
    const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
    let id: MemoryId | undefined
    if (action === 'correct') {
      const seed = await ui.remember(h.agent, '普通占位说明', 'user_fact', 'session', undefined, signal)
      if (!('record' in seed) || seed.record === undefined) throw new Error('book seed failed')
      id = seed.record.id
    }
    const before = (await h.reopen()).history({ sessionId: h.agent.session.id })
    h.setChoice('取消')
    const result = id === undefined ? await ui.remember(h.agent, text, 'user_fact', undefined, undefined, signal) : await ui.correct(h.agent, id, text, undefined, signal)
    expect(result).toHaveProperty('cancelled', true)
    expect(h.questionCount(), action).toBe(1)
    expect(JSON.stringify(h.questionRequests[0]!.questions)).toContain(text)
    const reopened = await h.reopen()
    expect(reopened.history({ sessionId: h.agent.session.id })).toEqual(before)
    expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes({ sessionId: h.agent.session.id })).toEqual([])
    expect(h.adapter.requests).toBe(0)
  }
})

it('rejects another live root before its approval request can include a private target', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  const old = await ui.remember(h.agent, '会话A私有合成事实', 'user_fact', 'session', undefined, signal)
  if (!('record' in old) || old.record === undefined) throw new Error('private seed failed')
  await ui.setCautious(h.agent, true, signal)
  await h.send('把会话A私有合成事实更正为公开新值')
  h.setChoice('保存记忆')
  expect((await h.call('avenlo_memory_correct', { ...proposal, text: '公开新值', replaces: old.record.id, scope: 'global' })).isError).toBe(false)
  const draft = (await h.reopen()).drafts()[0]!
  const other = await h.loop.create(SessionId('private-card-other'), { provider: 'mock', model: 'mock' })
  const page = await ui.overview(other, 0, 0, 0, 0, signal)
  expect(page.pending.map(row => row.id)).toContain(draft.id)
  expect(JSON.stringify(page)).not.toContain('会话A私有合成事实')
  expect((await h.reopen()).get(old.record.id, { sessionId: other.session.id })).toBeUndefined()
  const before = h.questionCount(), originalDrafts = (await h.reopen()).drafts()
  h.setChoice('批准')
  await expect(ui.review(other, [draft.id], signal)).rejects.toThrow(/可见|范围/)
  expect(h.questionCount()).toBe(before)
  expect(h.questionRequests.filter(request => request.agent === other)).toEqual([])
  expect((await h.reopen()).drafts()).toEqual(originalDrafts)
  await ui.review(h.agent, [draft.id], signal)
  expect((await h.reopen()).get(draft.id, { sessionId: h.agent.session.id })?.text).toBe('公开新值')
  expect(JSON.stringify(h.questionRequests.at(-1)?.questions)).toContain('会话A私有合成事实')
})

it('binds one native user input automatically, then requires a true local user source_seq', async () => {
  const h = await fixture()
  expect((await h.call('avenlo_memory_draft', proposal)).isError).toBe(false)
  const firstSeq = h.agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'user')!.seq
  await h.send('继续检查，来源仍需要指向原消息。')
  expect((await h.call('avenlo_memory_draft', proposal)).isError).toBe(true)
  expect((await h.call('avenlo_recent_note', { text: '部署检查完成', detail: '进度事件', sharing: 'session' })).isError).toBe(true)
  expect((await h.call('avenlo_memory_draft', { ...proposal, source_seq: firstSeq })).isError).toBe(false)
  const invalidSeq = h.agent.session.snapshotEvents().find(event => event.type !== 'user/message')!.seq
  expect((await h.call('avenlo_memory_draft', { ...proposal, source_seq: invalidSeq })).isError).toBe(true)
  expect((await h.call('avenlo_memory_draft', { ...proposal, source_seq: 999_999 })).isError).toBe(true)
  const drafts = (await h.reopen()).drafts()
  expect(drafts).toHaveLength(2)
  for (const draft of drafts) {
    expect(draft.source.kind).not.toBe('owner-ui')
    if (draft.source.kind === 'owner-ui' || draft.source.kind === 'subagent-proposal') throw new Error('Session draft unexpectedly contains a non-session source')
    expect(draft.source.sessionId).toBe(h.agent.session.id)
    expect(draft.source.seqs[0]).toBe(firstSeq)
  }
})

it('does not re-expose historical source text when a direct caller has no logged turn', async () => {
  const h = await fixture()
  await h.send('这一条同样只属于过去输入。')
  const result = await h.call('avenlo_memory_draft', proposal)
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('source_refs=[]')
  expect(JSON.stringify(result)).not.toContain('用户偏好绿茶')
  expect(JSON.stringify(result)).not.toContain('这一条同样只属于过去输入')
})

it('does not retain an unrelated preference draft from a weather or deployment request', async () => {
  const h = await fixture(false)
  await h.send('检查部署进度并看看今天的天气')
  expect((await h.call('avenlo_memory_draft', proposal)).isError).toBe(true)
  expect((await h.reopen()).drafts()).toEqual([])
})

it('provides the human read/review service over the same owner without sending a model prompt', async () => {
  const h = await fixture()
  await h.call('avenlo_memory_draft', proposal)
  const ui = getOwnerMemoryUi(h.ctx)
  expect(ui).toBeDefined()
  const signal = new AbortController().signal
  const page = await ui.overview(h.agent, 0, 0, 0, 0, signal)
  expect(page.pending).toHaveLength(1)
  expect(page.approved).toHaveLength(0)
  const before = h.adapter.requests
  const draft = page.pending[0]!
  await ui.review(h.agent, [draft.id], signal)
  expect(h.adapter.requests).toBe(before)
  expect((await ui.overview(h.agent, 0, 0, 0, 0, signal)).pending).toHaveLength(0)
  expect((await ui.overview(h.agent, 0, 0, 0, 0, signal)).approved.map(record => record.id)).toEqual([draft.id])
  const questions = h.questionCount()
  await expect(ui.review(h.agent, [], signal)).resolves.toEqual({ approve: [], reject: [] })
  expect(h.questionCount()).toBe(questions)
})

it('can review retained drafts from an idle conversation before its first model request', async () => {
  const h = await fixture(false, true)
  expect(h.adapter.requests).toBe(0)
  const signal = new AbortController().signal
  const ui = getOwnerMemoryUi(h.ctx)
  const pending = (await ui.overview(h.agent, 0, 0, 0, 0, signal)).pending
  expect(pending).toHaveLength(1)
  await ui.review(h.agent, [pending[0]!.id], signal)
  expect(h.questionCount()).toBe(1)
  expect(h.adapter.requests).toBe(0)
  expect((await ui.overview(h.agent, 0, 0, 0, 0, signal)).approved[0]?.text).toBe('原会话留下的待批内容')
})

it('routes forget and shared-note tools through the real question service instead of direct writes', async () => {
  const h = await fixture()
  expect((await h.call('avenlo_memory_draft', proposal)).isError).toBe(false)
  const draft = (await h.reopen()).drafts()[0]!
  expect((await h.call('avenlo_memory_review', { ids: [draft.id] })).isError).toBe(false)
  h.setChoice('取消')
  const before = h.questionCount()
  expect((await h.call('avenlo_memory_forget', { ids: [draft.id] })).isError).toBe(false)
  expect(h.questionCount()).toBe(before + 1)
  expect((await h.reopen()).get(draft.id)).toBeDefined()
  await h.send('部署检查完成。部署重验完成。请决定是否分享这项新进展。')
  const eventSeq = h.agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')!.seq
  const recent = { text: '部署检查完成', detail: '独立部署事件', sharing: 'shared', source_seq: eventSeq }
  expect((await h.call('avenlo_recent_note', recent)).isError).toBe(false)
  expect((await h.reopen()).renderRecent(SessionId('other'), new Set())).toBe('')
  h.setChoice('分享到其他会话')
  expect((await h.call('avenlo_recent_note', recent)).isError).toBe(false)
  expect((await h.reopen()).renderRecent(SessionId('other'), new Set())).toContain('部署检查完成')
  await h.questionFiber.dispose()
  expect((await h.call('avenlo_memory_forget', { ids: [draft.id] })).isError).toBe(true)
  expect((await h.call('avenlo_recent_note', { ...recent, text: '部署重验完成' })).isError).toBe(true)
  expect((await h.reopen()).get(draft.id)).toBeDefined()
})

it('allows avenlo_memory_forget to forget needs_reverify records instead of rejecting them', async () => {
  let childId: MemoryId | undefined
  const h = await fixture(true, false, async (seed) => {
    const sig = new AbortController().signal
    const sid = SessionId('historical')
    const view = { sessionId: sid }
    const parentGood = (await seed.remember({
      category: 'user_fact',
      text: '稳定前置规范：接口必须保留追踪字段',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: '规范依据', nature: 'reported' },
    }, view, sig)).record
    const parentBad = (await seed.remember({
      category: 'user_fact',
      text: '临时前置假设：网关超时固定五秒',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: '临时假设', nature: 'reported' },
    }, view, sig)).record
    if (parentGood === undefined || parentBad === undefined) throw new Error('failed to seed parents')
    const child = (await seed.remember({
      category: 'user_fact',
      text: '综合派生结论：网关日志记录追踪字段',
      scope: { kind: 'global' },
      derivedFrom: [parentGood.id, parentBad.id],
      source: { sessionId: sid, seqs: [3], detail: '派生结论', nature: 'reported' },
    }, view, sig)).record
    if (child === undefined) throw new Error('failed to seed child')
    childId = child.id
    await seed.rollbackCausalClosure(parentBad.id, view, sig)
  })
  if (childId === undefined) throw new Error('missing seeded childId')
  expect((await h.reopen()).getForgettable(childId)?.status).toBe('needs_reverify')
  h.setChoice('确认忘记')
  const forgotten = await h.call('avenlo_memory_forget', { ids: [childId] })
  expect(forgotten.isError).toBe(false)
  expect((await h.reopen()).getForgettable(childId)).toBeUndefined()
})

it('lets the human memory book create, correct, scope and forget through its original Host without model requests', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  const created = await ui.remember(h.agent, '用户喜欢图解', 'user_fact', 'global', undefined, signal)
  if (!('record' in created) || created.record === undefined) throw new Error('manual remembering failed')
  expect(created.record).toBeDefined()
  const first = created.record
  const corrected = await ui.correct(h.agent, first.id, '用户喜欢图与文字一起解释', undefined, signal)
  if (!('record' in corrected) || corrected.record === undefined) throw new Error('manual correction failed')
  expect(corrected.record?.id).not.toBe(first.id)
  const scoped = await ui.changeScope(h.agent, corrected.record.id, 'session', signal)
  if (!('record' in scoped) || scoped.record === undefined) throw new Error('scope change failed')
  expect(scoped).toHaveProperty('record.scope.kind', 'session')
  const page = await ui.overview(h.agent, 0, 0, 0, 0, signal)
  expect(page.history.some(row => row.id === first.id && row.status === 'superseded')).toBe(true)
  expect(page.evolutions).toHaveLength(2)
  await ui.setCautious(h.agent, true, signal)
  expect((await ui.overview(h.agent, 0, 0, 0, 0, signal)).cautious).toBe(true)
  await ui.forget(h.agent, [scoped.record.id], signal)
  expect((await ui.overview(h.agent, 0, 0, 0, 0, signal)).approved).toEqual([])
  expect(h.adapter.requests).toBe(0)
})

it('returns authoritative undo state when the original audit and its undo occupy different pages', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  const first = await ui.remember(h.agent, '共同任务初始记录', 'shared_experience', 'session', undefined, signal)
  if (!('record' in first) || first.record === undefined) throw new Error('target seed failed')
  await ui.correct(h.agent, first.record.id, '共同任务修订记录', undefined, signal)
  const original = (await ui.overview(h.agent, 0, 0, 0, 0, signal)).evolutions[0]!
  let filler = await ui.remember(h.agent, '填充事实0', 'user_fact', 'session', undefined, signal)
  if (!('record' in filler) || filler.record === undefined) throw new Error('filler seed failed')
  let id = filler.record.id
  for (let index = 1; index <= 25; index++) {
    filler = await ui.correct(h.agent, id, `填充事实${index}`, undefined, signal)
    if (!('record' in filler) || filler.record === undefined) throw new Error('filler correction failed')
    id = filler.record.id
  }
  await ui.undo(h.agent, original.id, signal)
  const recent = await ui.overview(h.agent, 0, 0, 0, 0, signal), older = await ui.overview(h.agent, 0, 0, 0, 1, signal)
  expect(recent.evolutions.some(row => row.undoOf === original.id)).toBe(true)
  expect(older.evolutions.some(row => row.undoOf === original.id)).toBe(false)
  expect(older.evolutions.find(row => row.id === original.id)).toHaveProperty('undone', true)
  expect(recent.evolutions.find(row => row.kind === 'replace')).toHaveProperty('undone', false)
  const avenloDir = join(h.directory, 'avenlo'), before = readCoreMemoryDoc(avenloDir).memories
  await expect(ui.undo(h.agent, original.id, signal)).rejects.toThrow(/已撤销/)
  expect(readCoreMemoryDoc(avenloDir).memories).toEqual(before)
  expect((await h.reopen()).evolutions({ sessionId: h.agent.session.id }).find(row => row.id === original.id)).toHaveProperty('undone', true)
  expect(h.adapter.requests).toBe(0)
})

it('pages current facts, history and evolutions independently through the human Remote', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  let result = await ui.remember(h.agent, '我喜欢格式0', 'user_fact', 'global', undefined, signal)
  if (!('record' in result) || result.record === undefined) throw new Error('seed failed')
  let id = result.record.id
  for (let index = 1; index <= 25; index++) {
    result = await ui.correct(h.agent, id, `我喜欢格式${index}`, undefined, signal)
    if (!('record' in result) || result.record === undefined) throw new Error('correction failed')
    id = result.record.id
  }
  for (let index = 0; index < 4; index++) await ui.remember(h.agent, `我喜欢茶种${index}`, 'user_fact', 'global', undefined, signal)
  const page = await ui.overview(h.agent, 0, 0, 1, 0, signal)
  expect(page.approved).toHaveLength(5); expect(page.approvedPages).toBe(1)
  expect(page.history).toHaveLength(5); expect(page.historyPage).toBe(1); expect(page.historyPages).toBe(2)
  expect(page.evolutions).toHaveLength(20); expect(page.evolutionPage).toBe(0); expect(page.evolutionPages).toBe(2)
  const clamped = await ui.overview(h.agent, 0, 99, 0, 99, signal)
  expect(clamped.approved).toHaveLength(5); expect(clamped.approvedPage).toBe(0)
  expect(clamped.history).toHaveLength(20); expect(clamped.historyPage).toBe(0)
  expect(clamped.evolutions).toHaveLength(5); expect(clamped.evolutionPage).toBe(1)
})

it.each(['correct', 'changeScope'] as const)('keeps a human %s in a cautious draft until its own review', async (operation) => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  const seeded = await ui.remember(h.agent, '我喜欢茶', 'user_fact', 'global', undefined, signal)
  if (!('record' in seeded) || seeded.record === undefined) throw new Error('seed failed')
  const old = seeded.record
  await ui.setCautious(h.agent, true, signal)
  const result = operation === 'correct'
    ? await ui.correct(h.agent, old.id, '我不喜欢茶', undefined, signal)
    : await ui.changeScope(h.agent, old.id, 'session', signal)
  if (!('state' in result) || result.state !== 'draft' || result.draft === undefined) throw new Error('expected cautious draft')
  expect(result.draft.replaces).toBe(old.id)
  let page = await ui.overview(h.agent, 0, 0, 0, 0, signal)
  expect(page.approved.map(row => row.id)).toEqual([old.id])
  await ui.review(h.agent, [result.draft.id], signal)
  page = await ui.overview(h.agent, 0, 0, 0, 0, signal)
  expect(page.approved.map(row => row.id)).toEqual([result.draft.id])
  expect(page.evolutions).toHaveLength(1)
  expect(h.adapter.requests).toBe(0)
})

it('honors an explicit local scope without requiring a workspace for a project fact', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx)
  const result = await ui.remember(h.agent, '项目使用 pnpm', 'user_fact', 'session', undefined, new AbortController().signal)
  if (!('record' in result) || result.record === undefined) throw new Error('local project fact was not retained')
  expect(result.record.scope).toEqual({ kind: 'session', sessionId: h.agent.session.id })
})

it.each(['保存记忆', '取消'])('confirms explicit human global scope independently of workspace identity: %s', async (choice) => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  h.setChoice(choice)
  const result = await ui.remember(h.agent, '项目使用 pnpm', 'user_fact', 'global', undefined, signal)
  expect(h.questionCount()).toBe(1)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id }).map(row => row.scope.kind)).toEqual(choice === '保存记忆' ? ['global'] : [])
  if (choice === '取消') expect(result).toEqual({ cancelled: true })
  else expect(result).toHaveProperty('state', 'active')
  expect(h.adapter.requests).toBe(0)
})

it('rejects explicit workspace scope without workspace identity and keeps omitted project scope in this session', async () => {
  const h = await fixture(false), ui = getOwnerMemoryUi(h.ctx)
  await expect(async () => ui.remember(h.agent, '项目使用 pnpm', 'user_fact', 'workspace', undefined, new AbortController().signal)).rejects.toThrow(/workspace|工作区/)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
  const fallback = await ui.remember(h.agent, '项目使用 pnpm', 'user_fact', undefined, undefined, new AbortController().signal)
  expect(fallback).toHaveProperty('state', 'active')
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id }).map(row => row.scope)).toEqual([{ kind: 'session', sessionId: h.agent.session.id }])
  expect(h.questionCount()).toBe(0)
})
