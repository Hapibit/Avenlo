import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { parseRecent } from '../src/durable.ts'
import type { MemoryCategory, MemoryId } from '../src/types.ts'

const directories: string[] = []
const source = { sessionId: SessionId('original-user'), seqs: [1], detail: '原消息中的偏好', nature: 'reported' as const }
const eventSource = { ...source, seqs: [9], detail: '独立的部署事件' }
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-retention-fix-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  }
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-retention-fix-'))
  directories.push(directory)
  return { directory, store: await MemoryStore.open(directory) }
}
async function approve(store: MemoryStore, text: string, category: MemoryCategory = 'user_fact', derivedFrom?: MemoryId[]) {
  const draft = await store.propose({ category, text, source, ...derivedFrom === undefined ? {} : { derivedFrom } })
  await store.completeReview(store.createReview(draft.id), { approve: [draft.id], reject: [] })
  return draft
}

it('does not turn an empty model query into a complete approved-memory listing', async () => {
  const { store } = await fixture()
  const fact = await approve(store, '用户偏好绿茶')
  expect(store.search('')).toEqual([])
  expect(store.search('  \n\t ')).toEqual([])
  expect(store.search('绿茶').map(record => record.id)).toEqual([fact.id])
  expect(store.listApproved().map(record => record.id)).toEqual([fact.id])
})

it('rejects unlinked known facts and their source records while permitting an independent event', async () => {
  const { store } = await fixture()
  const fact = await approve(store, '用户偏好绿茶')
  await expect(store.appendRecent({ text: '用户偏好绿茶。', source: eventSource, sharing: 'session' })).rejects.toThrow(/memory_ids|关联/)
  await expect(store.appendRecent({ text: '原消息里的这项偏好仍有效', source, sharing: 'session' })).rejects.toThrow(/memory_ids|关联/)
  await expect(store.appendRecent({ text: '用户偏好绿茶', source, sharing: 'session', memoryIds: [fact.id] })).resolves.toBeDefined()
  await expect(store.appendRecent({ text: '部署检查已完成', source: eventSource, sharing: 'session' })).resolves.toBeDefined()
  const pending = await store.propose({ category: 'user_fact', text: '未批准的候选偏好', source: eventSource })
  await expect(store.appendRecent({ text: pending.text, source: eventSource, sharing: 'session' })).rejects.toThrow(/草稿|批准/)
})

it.each([['我喜欢 C', '我喜欢 C++'], ['我喜欢茶', '我喜欢茶叶']])('keeps the distinct near note %s versus %s after forgetting', async (text, distinct) => {
  const { store, directory } = await fixture()
  const fact = await approve(store, text)
  const independent = { ...source, seqs: [7], detail: '不同的合成原话' }
  await expect(store.appendRecent({ text: distinct, source: independent, sharing: 'shared' })).resolves.toBeDefined()
  const otherDraft = await store.propose({ category: 'user_fact', text: distinct, source: { ...source, seqs: [8] } })
  await store.completeReview(store.createReview(otherDraft.id), { approve: [otherDraft.id], reject: [] })
  await store.forget(fact.id)
  const reopened = await MemoryStore.open(directory)
  expect(reopened.get(otherDraft.id)?.text).toBe(distinct)
  expect(reopened.renderRecent(SessionId('reader'), new Set())).toContain(distinct)
})

it('keeps longer different-source notes while still clearing exact, explicit and same-source notes', async () => {
  const { store, directory } = await fixture()
  const fact = await approve(store, '我喜欢茶')
  await store.appendRecent({ text: '我喜欢茶。', source: eventSource, sharing: 'shared', memoryIds: [fact.id] })
  await store.appendRecent({ text: '相关偏好', source: { ...eventSource, seqs: [10] }, sharing: 'shared', memoryIds: [fact.id] })
  await store.appendRecent({ text: '原话里的另一件事', source, sharing: 'shared', memoryIds: [fact.id] })
  await store.appendRecent({ text: '刚才确认我喜欢茶', source: { ...eventSource, seqs: [11] }, sharing: 'shared' })
  await store.forget(fact.id)
  expect((await MemoryStore.open(directory)).recentNotes({ sessionId: SessionId('reader') }).map(note => note.text)).toEqual(['刚才确认我喜欢茶'])
})

it('finishes physical recent cleanup inside forget, including derived links and unlinked legacy copies', async () => {
  const { store, directory } = await fixture()
  const fact = await approve(store, '用户偏好绿茶')
  const derived = await approve(store, '一起讨论过绿茶偏好', 'shared_experience', [fact.id])
  const refs = [fact.id, derived.id]
  await store.appendRecent({ text: '偏好及讨论要点', source, sharing: 'session', memoryIds: refs })
  await store.appendRecent({ text: '部署检查已完成', source: eventSource, sharing: 'session' })
  const recentFile = join(directory, 'recent.json')
  const prior = parseRecent(JSON.parse(await readFile(recentFile, 'utf8')))
  prior.notes.push({ id: 'legacy-unlinked', at: new Date().toISOString(), text: '用户偏好绿茶', source, sharing: 'shared', shadowedSeqs: [] })
  await writeFile(recentFile, JSON.stringify(prior), 'utf8')
  await store.forget(fact.id)
  const disk = parseRecent(JSON.parse(await readFile(recentFile, 'utf8')))
  expect(disk.notes).toHaveLength(1)
  expect(disk.notes[0]?.text).toBe('部署检查已完成')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.get(fact.id)).toBeUndefined()
  expect(reopened.get(derived.id)).toBeUndefined()
  expect(reopened.renderRecent(source.sessionId, new Set())).not.toContain('绿茶')
  expect(reopened.renderRecent(SessionId('other'), new Set())).not.toContain('绿茶')
})

it('invalidates dependent facts without promoting them to directly forgotten roots', async () => {
  const { store } = await fixture(), view = { sessionId: source.sessionId }
  const parent = await approve(store, '用户偏好绿茶')
  const child = await approve(store, '讨论过这项偏好', 'shared_experience', [parent.id])
  await store.forget(parent.id)
  expect(store.history(view).find(row => row.id === parent.id)?.status).toBe('deleted')
  expect(store.history(view).find(row => row.id === child.id)?.status).toBe('invalidated')
})

it('cleans old replacement roots without reviving the superseded value after forgetting its replacement', async () => {
  const { store, directory } = await fixture()
  const old = await approve(store, '过去偏好红茶')
  await store.appendRecent({ text: old.text, source, sharing: 'session', memoryIds: [old.id] })
  const next = await store.propose({ category: 'user_fact', text: '现在偏好绿茶', source, replaces: old.id })
  await store.completeReview(store.createReview(next.id), { approve: [next.id], reject: [] })
  await store.forget(next.id)
  const disk = parseRecent(JSON.parse(await readFile(join(directory, 'recent.json'), 'utf8')))
  expect(disk.notes).toEqual([])
  const reopened = await MemoryStore.open(directory)
  expect(reopened.search('偏好')).toEqual([])
  expect(reopened.renderRecent(source.sessionId, new Set())).toBe('')
})

it('forgets every merged source record after another correction and reopening', async () => {
  const { store, directory } = await fixture(), view = { sessionId: source.sessionId }
  const proposal = (text: string, seq: number) => ({ category: 'user_fact' as const, text, source: { ...source, seqs: [seq] }, scope: { kind: 'session' as const, sessionId: source.sessionId } })
  const first = (await store.remember(proposal('本周准备报告', 1), view)).record!
  await store.appendRecent({ text: '本周准备演示', source: { ...source, seqs: [2] }, sharing: 'shared' })
  const second = (await store.remember(proposal('本周准备演示', 2), view)).record!
  const merged = (await store.remember({ ...proposal('本周准备报告与演示', 3), merge: [first.id, second.id] }, view)).record!
  const changed = (await store.correct({ ...proposal('本周准备报告与演示及排练', 4), replaces: merged.id }, view)).record!
  await store.forget(changed.id)
  const reopened = await MemoryStore.open(directory)
  expect(reopened.listApproved(view)).toEqual([])
  expect(reopened.renderRecent(SessionId('other'), new Set())).toBe('')
  expect(JSON.parse(await readFile(join(directory, 'recent.json'), 'utf8'))).toHaveProperty('notes', [])
})

it('accepts the current merge as a reference to each source without coupling restored branches on forget', async () => {
  const { store } = await fixture(), view = { sessionId: source.sessionId }
  const proposal = (text: string, seq: number) => ({ category: 'user_fact' as const, text, source: { ...source, seqs: [seq] }, scope: { kind: 'session' as const, sessionId: source.sessionId } })
  const first = (await store.remember(proposal('本周准备报告', 1), view)).record!
  const second = (await store.remember(proposal('本周准备演示', 2), view)).record!
  const merged = (await store.remember({ ...proposal('本周准备报告与演示', 3), merge: [first.id, second.id] }, view)).record!
  await expect(store.appendRecent({ text: merged.text, source: { ...source, seqs: [2] }, sharing: 'shared', memoryIds: [merged.id] }, undefined, view)).resolves.toBeDefined()
  const changes = store.evolutions(view), evolution = changes.find(row => row.kind === 'merge')!
  const restored = await store.undo(evolution.id, view)
  const a = restored.find(row => row.text === first.text)!, b = restored.find(row => row.text === second.text)!
  await store.appendRecent({ text: b.text, source: { ...source, seqs: [2] }, sharing: 'shared', memoryIds: [b.id] }, undefined, view)
  await store.forget(a.id)
  expect(store.get(b.id, view)?.text).toBe(second.text)
  expect(store.renderRecent(SessionId('other'), new Set(), { sessionId: source.sessionId })).toContain(second.text)
})

it.each([false, true])('rejects superseded text even when given the current version id, merged=%s', async (merge) => {
  const { store, directory } = await fixture(), view = { sessionId: source.sessionId }
  const make = (text: string, seq: number) => ({ category: 'user_fact' as const, text, source: { ...source, seqs: [seq] }, scope: { kind: 'session' as const, sessionId: source.sessionId } })
  let old = (await store.remember(make('我喜欢红茶', 1), view)).record!
  if (merge) {
    const other = (await store.remember(make('我喜欢点心', 2), view)).record!
    old = (await store.remember({ ...make('我喜欢红茶和点心', 3), merge: [old.id, other.id] }, view)).record!
  }
  const next = (await store.correct({ ...make('我喜欢绿茶', 4), replaces: old.id }, view)).record!
  await expect(store.appendRecent({ text: old.text, source: { ...source, seqs: [9] }, sharing: 'shared', memoryIds: [next.id] }, undefined, view)).rejects.toThrow(/历史|当前|失效/)
  expect((await MemoryStore.open(directory)).recentNotes(view)).toEqual([])
})

it.each(['我喜欢红茶', ' 我 喜欢 红茶。'])('filters an old near copy after promotion/correction and keeps unrelated sources: %s', async (oldText) => {
  const { store, directory } = await fixture(), view = { sessionId: source.sessionId }
  await store.appendRecent({ text: oldText, source, sharing: 'session' })
  await store.appendRecent({ text: '另一会话的部署检查完成', source: { ...eventSource, sessionId: SessionId('independent-session') }, sharing: 'shared' })
  const old = (await store.remember({ category: 'user_fact', text: '我喜欢红茶', source }, view)).record!
  expect(store.renderRecent(source.sessionId, new Set(), view)).toContain('红茶')
  await store.correct({ category: 'user_fact', text: '我喜欢绿茶', source: { ...source, seqs: [2] }, scope: old.scope, replaces: old.id }, view)
  expect(store.renderRecent(source.sessionId, new Set(), view)).not.toContain('红茶')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.recentNotes(view).map(row => row.text)).toEqual(['另一会话的部署检查完成'])
  expect(reopened.renderRecent(source.sessionId, new Set(), view)).not.toContain('红茶')
  expect(reopened.renderRecent(source.sessionId, new Set(), view)).toContain('另一会话的部署检查完成')
  expect(reopened.listApproved(view).map(row => row.text)).toEqual(['我喜欢绿茶'])
})
