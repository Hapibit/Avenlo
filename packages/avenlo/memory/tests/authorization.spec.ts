import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { MemoryHost } from '../src/approval.ts'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

const directories: string[] = []
const source = { sessionId: SessionId('authorization-source'), seqs: [1], detail: '用户原事件的合成说明', nature: 'reported' as const }
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-authorization-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  }
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-authorization-'))
  directories.push(directory)
  const store = await MemoryStore.open(directory)
  const first = await store.propose({ category: 'user_fact', text: '用户偏好绿茶', source })
  const second = await store.propose({ category: 'ai_background', text: '设定来自海边', source: { ...source, nature: 'fictional' } })
  return { directory, store, first, second }
}
function answer(request: AskUserQuestionRequest, selected: readonly string[], custom?: string): AskUserQuestionAnswer {
  return {
    answers: request.questions.map(question => ({ id: question.id, selected: [...selected], ...custom === undefined ? {} : { custom } })),
  }
}

it('asks one single-choice question per draft in one request, with complete visible descriptions', async () => {
  const { store, first, second } = await fixture()
  let calls = 0
  const host = new MemoryHost(store, async (request) => {
    calls++
    expect(request.questions).toHaveLength(2)
    for (const [index, question] of request.questions.entries()) {
      expect(question.multiSelect).toBe(false)
      expect(question.options?.map(option => option.label)).toEqual(['批准', '拒绝', '保留草稿'])
      for (const option of question.options ?? []) {
        expect(option.description).toContain(index === 0 ? first.text : second.text)
        expect(option.description).toContain(index === 0 ? '用户事实' : 'AI 背景')
        expect(option.description).toContain(source.detail)
      }
    }
    return { answers: [
      { id: request.questions[0]!.id, selected: ['批准'], custom: '这是我的补充说明' },
      { id: request.questions[1]!.id, selected: ['拒绝'] },
    ] }
  })
  expect(await host.confirm([first.id, second.id])).toEqual({ approve: [first.id], reject: [second.id] })
  expect(calls).toBe(1)
  expect(store.get(first.id)?.text).toBe(first.text)
  expect(store.get(second.id)).toBeUndefined()
  expect(store.drafts()).toEqual([])
})

it.each(['skip', 'free-text', 'empty-batch', 'close'] as const)('keeps all drafts without an error for Composer %s', async (mode) => {
  const { store, first, second } = await fixture()
  const host = new MemoryHost(store, async (request) => {
    if (mode === 'close') throw Object.assign(new Error('closed by user'), { code: 'ASK_CANCELLED' })
    if (mode === 'empty-batch') return { answers: [] }
    return answer(request, [], mode === 'free-text' ? '先保留这些内容' : undefined)
  })
  await expect(host.confirm([first.id, second.id])).resolves.toEqual({ approve: [], reject: [] })
  expect(store.drafts().map(draft => draft.id)).toEqual([first.id, second.id])
  expect(store.get(first.id)).toBeUndefined()
  expect(store.get(second.id)).toBeUndefined()
})

it.each(['取消', 'skip', 'free-text', '确认忘记'])('requires the exact forget gesture; Composer %s preserves or deletes truthfully', async (choice) => {
  const { store, directory, first } = await fixture()
  await store.completeReview(store.createReview(first.id), { approve: [first.id], reject: [] })
  const host = new MemoryHost(store, async (request) => {
    expect(store.get(first.id)).toBeDefined()
    expect(request.questions).toHaveLength(1)
    const question = request.questions[0]!
    expect(question.multiSelect).toBe(false)
    expect(question.options?.map(option => option.label)).toEqual(['确认忘记', '取消'])
    expect(JSON.stringify(question)).toContain(first.text)
    return answer(request, choice === 'skip' || choice === 'free-text' ? [] : [choice], choice === 'free-text' ? '忘了吧' : undefined)
  })
  const decision = await host.forget(first.id)
  const confirmed = choice === '确认忘记'
  expect(decision.forgotten).toEqual(confirmed ? [first.id] : [])
  expect((await MemoryStore.open(directory)).get(first.id) === undefined).toBe(confirmed)
})

it.each(['分享到其他会话', '仅本会话', '取消', 'skip', 'free-text'])('does not publish shared notes before the %s decision', async (choice) => {
  const { store } = await fixture()
  const host = new MemoryHost(store, async (request) => {
    expect(store.renderRecent(SessionId('other'), new Set())).toBe('')
    expect(request.questions[0]!.multiSelect).toBe(false)
    expect(request.questions[0]!.options?.map(option => option.label)).toEqual(['仅本会话', '分享到其他会话', '取消'])
    return answer(request, choice === 'skip' || choice === 'free-text' ? [] : [choice], choice === 'free-text' ? '随便' : undefined)
  })
  const decision = await host.retainRecent({ text: '部署验证已经完成', source, sharing: 'shared' })
  expect(Boolean(decision.note)).toBe(choice === '分享到其他会话' || choice === '仅本会话')
  expect(store.renderRecent(SessionId('other'), new Set()).includes('部署验证已经完成')).toBe(choice === '分享到其他会话')
  expect(store.renderRecent(source.sessionId, new Set()).includes('部署验证已经完成')).toBe(choice === '分享到其他会话' || choice === '仅本会话')
})

it('fails closed without a question provider for approval, forget and shared-note writes', async () => {
  const { store, first, second } = await fixture()
  await store.completeReview(store.createReview(first.id), { approve: [first.id], reject: [] })
  const host = new MemoryHost(store, async () => { throw new Error('NO_PROVIDER') })
  await expect(host.confirm(second.id)).rejects.toThrow('NO_PROVIDER')
  await expect(host.forget(first.id)).rejects.toThrow('NO_PROVIDER')
  await expect(host.retainRecent({ text: '部署验证已经完成', source: { ...source, seqs: [2] }, sharing: 'shared' })).rejects.toThrow('NO_PROVIDER')
  expect(store.get(first.id)).toBeDefined()
  expect(store.renderRecent(SessionId('other'), new Set())).toBe('')
})

it('does not forget a replacement committed while its old confirmation is waiting in the queue', async () => {
  const { store, first } = await fixture()
  await store.completeReview(store.createReview(first.id), { approve: [first.id], reject: [] })
  let replacement: Awaited<ReturnType<MemoryStore['propose']>> | undefined
  let commit: Promise<unknown> | undefined
  const host = new MemoryHost(store, async (request) => {
    replacement = await store.propose({ category: 'user_fact', text: '用户已更正为红茶', source, replaces: first.id })
    commit = store.completeReview(store.createReview(replacement.id), { approve: [replacement.id], reject: [] })
    return answer(request, ['确认忘记'])
  })
  await expect(host.forget(first.id)).rejects.toThrow(/变化|重新确认/)
  await commit
  expect(store.get(replacement!.id)?.text).toBe('用户已更正为红茶')
})
