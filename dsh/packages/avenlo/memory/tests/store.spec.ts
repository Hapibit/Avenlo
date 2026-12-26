import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore, writeRecent } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { corruptCoreDbFile, readCoreMemoryDoc, seedRawCoreMemoryRow } from './core-sqlite-test-helpers.ts'

const directories: string[] = []
async function open() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-memory-'))
  directories.push(directory)
  return { directory, store: await MemoryStore.open(directory) }
}
const source = { sessionId: SessionId('s1'), seqs: [1], detail: '用户在原会话中的表述', nature: 'reported' as const }
async function approve(store: MemoryStore, text: string, category: 'user_fact' | 'shared_experience' = 'user_fact') {
  const draft = await store.propose({ category, text, source })
  await store.completeReview(store.createReview(draft.id), { approve: [draft.id], reject: [] })
  return draft
}
afterEach(async () => {
  for (const path of directories.splice(0)) {
    closeRuntimeDb(path)
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})

it('recalls partial unspaced Chinese queries using lexical overlap', async () => {
  const { store } = await open()
  const relevant = await approve(store, '用户正在学习异步编程与网络调试')
  await approve(store, '周末喜欢去海边散步')
  expect(store.search('异步排障').map(item => item.id)).toEqual([relevant.id])
})

it('retains BM25 lexical relevance when usage and freshness are comparable', async () => {
  const { store } = await open()
  const short = await approve(store, '异步')
  const long = await approve(store, '异步编程网络调试系统维护数据库连接')
  expect(store.search('异步排障').map(item => item.id)).toEqual([short.id, long.id])
  expect(store.search('异步排障', undefined, 1).map(item => item.id)).toEqual([short.id])
})

it('keeps listing in the human API, closes empty model queries and rejects out-of-range search limits', async () => {
  const { store } = await open()
  await approve(store, '编程')
  const shared = await approve(store, '一起散步', 'shared_experience')
  expect(store.search('  ', 'shared_experience')).toEqual([])
  expect(store.search('')).toEqual([])
  expect(store.listApproved()).toHaveLength(2)
  expect(store.search('散步', 'shared_experience').map(item => item.id)).toEqual([shared.id])
  expect(() => store.search('异步', undefined, 0)).toThrow(/limit/)
  expect(() => store.search('异步', undefined, 21)).toThrow(/limit/)
  expect(() => store.search('异步', undefined, 1.5)).toThrow(/limit/)
})

it('keeps substring hits ahead of lexical additions with the same bounded result count', async () => {
  const { store } = await open()
  const both = await approve(store, 'rust 与异步排障都在本周学习')
  const substring = await approve(store, 'rust language')
  const lexical = await approve(store, '学习异步编程')
  expect(store.search('rust 异步排障').map(item => item.id)).toEqual([both.id, substring.id, lexical.id])
  expect(store.search('rust 异步排障', undefined, 2).map(item => item.id)).toEqual([both.id, substring.id])
  expect(store.search('rust 异步', undefined, 1).map(item => item.id)).toEqual([both.id])
})

it('preserves single-character and punctuation substrings and supplements mixed code queries', async () => {
  const { store } = await open()
  const relevant = await approve(store, '图中记录 ZFS_4421 的异步处理，标记 ::ready()')
  expect(store.search('图').map(item => item.id)).toEqual([relevant.id])
  expect(store.search('::ready()').map(item => item.id)).toEqual([relevant.id])
  expect(store.search('ZFS_4421异步调优').map(item => item.id)).toEqual([relevant.id])
})

it('limits lexical recall to approved effective records in the selected category', async () => {
  const { store } = await open()
  const fact = await approve(store, '正在学习异步编程')
  const shared = await approve(store, '一起讨论异步执行', 'shared_experience')
  await store.propose({ category: 'user_fact', text: '异步排障尚待批准', source })
  expect(store.search('异步排障', 'user_fact').map(item => item.id)).toEqual([fact.id])
  expect(store.search('异步排障', 'shared_experience').map(item => item.id)).toEqual([shared.id])
})

it('rebuilds lexical recall after replacement, derived invalidation, deletion and reopen', async () => {
  const { store, directory } = await open()
  const old = await approve(store, '正在学习异步编程')
  const derived = await store.propose({ category: 'shared_experience', text: '一起讨论异步执行', source, derivedFrom: [old.id] })
  await store.completeReview(store.createReview(derived.id), { approve: [derived.id], reject: [] })
  expect(store.search('异步排障')).toHaveLength(2)
  const replacement = await store.propose({ category: 'user_fact', text: '现在学习网络调试', source, replaces: old.id })
  await store.completeReview(store.createReview(replacement.id), { approve: [replacement.id], reject: [] })
  expect(store.search('异步排障')).toEqual([])
  expect(store.search('网络排障').map(item => item.id)).toEqual([replacement.id])
  await store.forget(replacement.id)
  expect(store.search('网络排障')).toEqual([])
  expect((await MemoryStore.open(directory)).search('异步排障')).toEqual([])
  expect((await MemoryStore.open(directory)).search('网络排障')).toEqual([])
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
  expect(store.listApproved().map(item => item.category).sort()).toEqual(['ai_background', 'shared_experience'])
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
  await store.appendRecent({ text: '近期聊到上海生活', source, sharing: 'shared', memoryIds: [old.id, derived.id] })
  const corrected = await store.propose({ category: 'user_fact', text: '用户现住南京', source, replaces: old.id })
  await store.completeReview(store.createReview(corrected.id), { approve: [corrected.id], reject: [] })
  expect(store.search('上海')).toEqual([])
  expect(store.get(derived.id)).toBeUndefined()
  expect(store.renderRecent(SessionId('s2'), new Set())).toBe('')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.search('上海')).toEqual([])
  await reopened.forget(corrected.id)
  const again = await MemoryStore.open(directory)
  expect(again.search('上海 南京')).toEqual([])
  const disk = readCoreMemoryDoc(directory).memories
  expect(disk.records.find(item => item.id === old.id)?.supersededBy).toBe(corrected.id)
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
  const check = await MemoryStore.open(directory)
  expect(check.drafts()).toHaveLength(12)
  check.close()
  store.close()
  await corruptCoreDbFile(directory, '{broken')
  await expect(MemoryStore.open(directory)).rejects.toThrow()
})

it('creates its own nested data directory before initializing avenlo-core.sqlite', async () => {
  const { directory } = await open()
  const path = join(directory, 'avenlo', 'memory')
  const store = await MemoryStore.open(path)
  try {
    await store.propose({ category: 'user_fact', text: '首次启动也能保存草稿', source })
    const reopened = await MemoryStore.open(path)
    try {
      expect(reopened.drafts()).toHaveLength(1)
    } finally {
      reopened.close()
    }
  } finally {
    store.close()
  }
})

it('rejects an oversized durable draft instead of importing a row that bypasses write limits', async () => {
  const { directory, store } = await open()
  await store.propose({ category: 'user_fact', text: '有效候选', source })
  const data = readCoreMemoryDoc(directory).memories
  const [draft] = data.drafts
  if (draft === undefined) throw new Error('missing fixture draft')
  draft.text = '汉'.repeat(2000)
  store.close()
  seedRawCoreMemoryRow(directory, 'memory_drafts', draft.id, JSON.stringify(draft))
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

it('renders bounded voice summaries sorted by pinned and importance within visible scope', async () => {
  const { store } = await open()
  const normal = await approve(store, '普通用户偏好：喜欢简短回复')
  const important = await approve(store, '高优先级事实：当前主要在写 TypeScript')
  const pinned = await approve(store, '置顶共同经历：昨晚刚一起排查完语音断线', 'shared_experience')
  const s2View = { sessionId: SessionId('s2') }
  const s2Only = await store.propose({
    category: 'user_fact',
    text: '另一会话私有事实：不应泄漏到 s1',
    source: { sessionId: SessionId('s2'), seqs: [1], detail: '私有表述', nature: 'reported' },
    scope: { kind: 'session', sessionId: SessionId('s2') },
  }, undefined, s2View)
  await store.completeReview(store.createReview(s2Only.id, s2View), { approve: [s2Only.id], reject: [] })

  const ctrl = new AbortController()
  await store.setOwnerPreference(important.id, { importance: 80 }, null, ctrl.signal)
  await store.setOwnerPreference(pinned.id, { pinned: true, importance: 10 }, null, ctrl.signal)

  const rendered = store.renderVoiceSummary({ sessionId: SessionId('s1') })
  const lines = rendered.split('\n')
  expect(lines).toHaveLength(3)
  expect(lines[0]).toContain('[shared_experience] 置顶共同经历')
  expect(lines[1]).toContain('[user_fact] 高优先级事实')
  expect(lines[2]).toContain(normal.text)
  expect(rendered).not.toContain('不应泄漏到 s1')
})
