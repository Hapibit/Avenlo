import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore, writeRecent } from '../src/store.ts'

const directories: string[] = []
async function open() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-memory-'))
  directories.push(directory)
  return { directory, store: await MemoryStore.open(directory) }
}
const source = { sessionId: SessionId('s1'), seqs: [1], detail: '用户在原会话中的表述', nature: 'reported' as const }
afterEach(async () => {
  for (const path of directories.splice(0)) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})

it('keeps a proposal out of reads and recent context until a recorded review approves it', async () => {
  const { store } = await open()
  const draft = await store.propose({ category: 'user_fact', text: '用户喜欢用图理解问题', source })
  expect(store.search('图')).toEqual([])
  expect(store.get(draft.id)).toBeUndefined()
  expect(store.renderRecent(SessionId('s2'), new Set())).toBe('')
  const review = store.createReview(draft.id)
  await store.completeReview(review, { approve: [draft.id], reject: [] })
  expect(store.search('图').map(item => item.text)).toEqual(['用户喜欢用图理解问题'])
  expect(store.renderRecent(SessionId('s2'), new Set())).toBe('')
})

it('records one batch decision, rejects a forged review, and retains unselected drafts', async () => {
  const { store } = await open()
  const first = await store.propose({ category: 'ai_background', text: '角色设定：来自海边', source: { ...source, nature: 'fictional' } })
  const second = await store.propose({ category: 'shared_experience', text: '一起讨论过 Docker 网络', source })
  const third = await store.propose({ category: 'user_fact', text: '用户在学习容器', source })
  const review = store.createReview([first.id, second.id, third.id])
  await expect(store.completeReview({ ...review }, { approve: [first.id], reject: [] })).rejects.toThrow(/review|批准/)
  await store.completeReview(review, { approve: [first.id, second.id], reject: [] })
  expect(store.search('').map(item => item.category).sort()).toEqual(['ai_background', 'shared_experience'])
  expect(store.drafts().map(item => item.id)).toEqual([third.id])
  expect(store.approvals()).toHaveLength(1)
  await expect(store.completeReview(review, { approve: [third.id], reject: [] })).rejects.toThrow(/review|批准/)
})

it('persists replacement and derived invalidation so deleting the replacement never revives an old fact', async () => {
  const { store, directory } = await open()
  const old = await store.propose({ category: 'user_fact', text: '用户住在上海', source })
  await store.completeReview(store.createReview(old.id), { approve: [old.id], reject: [] })
  const derived = await store.propose({ category: 'shared_experience', text: '摘要：一起聊过上海生活', source, derivedFrom: [old.id] })
  await store.completeReview(store.createReview(derived.id), { approve: [derived.id], reject: [] })
  await store.appendRecent({ text: '近期聊到上海生活', source, sharing: 'shared', memoryIds: [old.id] })
  const corrected = await store.propose({ category: 'user_fact', text: '用户现住南京', source, replaces: old.id })
  await store.completeReview(store.createReview(corrected.id), { approve: [corrected.id], reject: [] })
  expect(store.search('上海')).toEqual([])
  expect(store.get(derived.id)).toBeUndefined()
  expect(store.renderRecent(SessionId('s2'), new Set())).toBe('')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.search('上海')).toEqual([])
  await reopened.forget(corrected.id)
  const again = await MemoryStore.open(directory)
  expect(again.search('')).toEqual([])
  const disk = JSON.parse(await readFile(join(directory, 'memories.json'), 'utf8'))
  expect(disk.records.find((item: { id: string }) => item.id === old.id).supersededBy).toBe(corrected.id)
})

it('applies source-based per-reader deduplication and explicit sharing without copying transcript messages', async () => {
  const { store } = await open()
  const writer = store.recentWriter()
  expect(Object.keys(writer)).toEqual(['append'])
  await writeRecent(writer, { text: '刚一起完成网络排查', source, sharing: 'shared' })
  expect(store.renderRecent(SessionId('s1'), new Set([1]))).toBe('')
  expect(store.renderRecent(SessionId('s2'), new Set())).toContain('刚一起完成网络排查')
  expect(store.renderRecent(SessionId('s1'), new Set())).toContain('刚一起完成网络排查')
  await store.appendRecent({ text: '仅本会话可用的短要点', source, sharing: 'session' })
  expect(store.renderRecent(SessionId('s2'), new Set())).not.toContain('仅本会话')
})

it('evicts whole old notes under item and complete UTF-8 context budgets and rejects an oversized note', async () => {
  const { directory } = await open()
  const store = await MemoryStore.open(directory, { maxRecentItems: 2, maxRecentBytes: 700 })
  for (const text of ['第一条', '第二条', '第三条']) await store.appendRecent({ text, source, sharing: 'shared' })
  const text = store.renderRecent(SessionId('s2'), new Set())
  expect(text).not.toContain('第一条')
  expect(text).toContain('第二条')
  expect(text).toContain('第三条')
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(700)
  await expect(store.appendRecent({ text: '汉'.repeat(800), source, sharing: 'shared' })).rejects.toThrow(/byte|字节|上限/)
  expect(store.renderRecent(SessionId('s2'), new Set())).toBe(text)
})

it('serializes concurrent writes and fails closed on malformed durable data', async () => {
  const { store, directory } = await open()
  await Promise.all(Array.from({ length: 12 }, (_, index) => store.propose({ category: 'user_fact', text: `事实 ${index}`, source })))
  expect((await MemoryStore.open(directory)).drafts()).toHaveLength(12)
  await writeFile(join(directory, 'memories.json'), '{broken', 'utf8')
  await expect(MemoryStore.open(directory)).rejects.toThrow()
})

it('creates its own nested data directory before acquiring a file writer lock', async () => {
  const { directory } = await open()
  const path = join(directory, 'avenlo', 'memory')
  const store = await MemoryStore.open(path)
  await store.propose({ category: 'user_fact', text: '首次启动也能保存草稿', source })
  expect((await MemoryStore.open(path)).drafts()).toHaveLength(1)
})

it('rejects an oversized durable draft instead of importing a file that bypasses write limits', async () => {
  const { directory, store } = await open()
  await store.propose({ category: 'user_fact', text: '有效候选', source })
  const path = join(directory, 'memories.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.drafts[0].text = '汉'.repeat(2000)
  await writeFile(path, JSON.stringify(data), 'utf8')
  await expect(MemoryStore.open(directory)).rejects.toThrow(/byte|字节|上限/)
})

it('does not commit an approved batch after its calling operation was cancelled', async () => {
  const { store } = await open()
  const draft = await store.propose({ category: 'user_fact', text: '批准后尚未提交的候选', source })
  const review = store.createReview(draft.id)
  const control = new AbortController()
  control.abort(new Error('operation cancelled'))
  await expect(store.completeReview(review, { approve: [draft.id], reject: [] }, control.signal)).rejects.toThrow('cancelled')
  expect(store.search('')).toEqual([])
  expect(store.drafts().map(item => item.id)).toEqual([draft.id])
})

it('rejects a correction derived indirectly from the fact it would invalidate', async () => {
  const { store } = await open()
  const old = await store.propose({ category: 'user_fact', text: '原事实', source })
  await store.completeReview(store.createReview(old.id), { approve: [old.id], reject: [] })
  const summary = await store.propose({ category: 'shared_experience', text: '由原事实派生的摘要', source, derivedFrom: [old.id] })
  await store.completeReview(store.createReview(summary.id), { approve: [summary.id], reject: [] })
  await expect(store.propose({ category: 'user_fact', text: '不能依赖自己旧摘要的更正', source, replaces: old.id, derivedFrom: [summary.id] })).rejects.toThrow(/derive|depend|依赖/)
  expect(store.get(old.id)).toBeDefined()
  expect(store.get(summary.id)).toBeDefined()
})

it('preserves historical fact-root dependencies when checking a replacement source', async () => {
  const { store } = await open()
  const first = await store.propose({ category: 'user_fact', text: '来源事实', source })
  await store.completeReview(store.createReview(first.id), { approve: [first.id], reject: [] })
  const derived = await store.propose({ category: 'shared_experience', text: '源事实的摘要', source, derivedFrom: [first.id] })
  await store.completeReview(store.createReview(derived.id), { approve: [derived.id], reject: [] })
  const revised = await store.propose({ category: 'shared_experience', text: '同一摘要的新版本', source, replaces: derived.id })
  await store.completeReview(store.createReview(revised.id), { approve: [revised.id], reject: [] })
  await expect(store.propose({ category: 'user_fact', text: '会使自己依赖来源失效的更正', source, replaces: first.id, derivedFrom: [revised.id] })).rejects.toThrow(/depend|依赖/)
  expect(store.get(first.id)).toBeDefined()
  expect(store.get(revised.id)).toBeDefined()
})
