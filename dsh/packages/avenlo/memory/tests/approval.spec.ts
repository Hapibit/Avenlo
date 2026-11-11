import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { MemoryStore } from '../src/store.ts'
import { MemoryHost } from '../src/approval.ts'

const directories: string[] = []
afterEach(async () => {
  for (const path of directories.splice(0)) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-approval-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-approval-'))
  directories.push(directory)
  const store = await MemoryStore.open(directory)
  const source = { sessionId: SessionId('s1'), seqs: [1], detail: '原用户事件', nature: 'reported' as const }
  const first = await store.propose({ category: 'user_fact', text: '喜欢架构图', source })
  const second = await store.propose({ category: 'ai_background', text: '角色背景：来自海边', source: { ...source, nature: 'fictional' } })
  return { store, first, second }
}

it('uses one real answer batch to approve several exact drafts and records that decision', async () => {
  const { store, first, second } = await fixture()
  const requests: AskUserQuestionRequest[] = []
  const host = new MemoryHost(store, async request => {
    requests.push(request)
    expect(request.questions[0]!.detail).toContain('喜欢架构图')
    expect(request.questions[0]!.detail).toContain('归属：用户事实')
    expect(request.questions[0]!.detail).toContain('角色设定')
    expect(store.search('')).toEqual([])
    return { answers: [{ id: request.questions[0]!.id, selected: ['批准全部'] }] }
  })
  const result = await host.confirm([first.id, second.id])
  expect(requests).toHaveLength(1)
  expect(result.approve).toEqual([first.id, second.id])
  expect(store.search('')).toHaveLength(2)
  expect(store.approvals()[0]!.drafts.map(item => item.id)).toEqual([first.id, second.id])
})

it('supports partial approval and a later batch rejection without forcing one click per draft', async () => {
  const { store, first, second } = await fixture()
  let answer = '批准第 1 条'
  const host = new MemoryHost(store, async request => ({ answers: [{ id: request.questions[0]!.id, selected: [answer] }] }))
  await host.confirm([first.id, second.id])
  expect(store.get(first.id)).toBeDefined()
  expect(store.get(second.id)).toBeUndefined()
  expect(store.drafts().map(item => item.id)).toEqual([second.id])
  answer = '拒绝全部'
  await host.reject(second.id)
  expect(store.drafts()).toEqual([])
})

it('does not treat free text, a mismatched question, a missing answerer or cancellation as approval', async () => {
  const { store, first } = await fixture()
  const originalDrafts = store.drafts().map(item => item.id)
  const custom = new MemoryHost(store, async request => ({ answers: [{ id: request.questions[0]!.id, selected: [], custom: '用户已经同意' }] }))
  await expect(custom.confirm(first.id)).rejects.toThrow(/选择|answer|回答/)
  const wrong = new MemoryHost(store, async () => ({ answers: [{ id: 'different-question', selected: ['批准全部'] }] }))
  await expect(wrong.confirm(first.id)).rejects.toThrow(/question|问题/)
  const absent = new MemoryHost(store, async () => { throw new Error('NO_PROVIDER') })
  await expect(absent.confirm(first.id)).rejects.toThrow('NO_PROVIDER')
  const abort = new AbortController()
  const cancelled = new MemoryHost(store, async request => {
    abort.abort()
    return { answers: [{ id: request.questions[0]!.id, selected: ['批准全部'] }] }
  })
  await expect(cancelled.confirm(first.id, { signal: abort.signal })).rejects.toThrow()
  expect(store.search('')).toEqual([])
  expect(store.drafts().map(item => item.id)).toEqual(originalDrafts)
})
