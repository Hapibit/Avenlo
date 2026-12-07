import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { parseMemories } from '../src/durable.ts'

const dirs: string[] = []
const signal = () => new AbortController().signal
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-owner-')); dirs.push(directory)
  const store = await MemoryStore.open(directory, {}, () => { throw new Error('original Session closed') })
  return { directory, store }
}
afterEach(async () => {
  for (const directory of dirs.splice(0)) {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-owner-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  }
})
it('manages global memory without Agent or selected Session and preserves owner evidence on reopen', async () => {
  const { store, directory } = await fixture()
  const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  expect(plan.requiresConfirmation).toBe(false)
  const saved = await store.commitOwner(plan.id, signal())
  expect(saved.write?.record?.scope).toEqual({ kind: 'global' })
  expect(saved.write?.record?.source).toMatchObject({ kind: 'owner-ui', nature: 'reported' })
  expect(saved.write?.record?.source).not.toHaveProperty('sessionId')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.ownerOverview('all', 0, 0, 0, 0).approved).toHaveLength(1)
  expect(JSON.parse(await readFile(join(directory, 'memories.json'), 'utf8'))).toHaveProperty('format', 2)
})

it('keeps the exact owner preview available after a competing file lock times out', async () => {
  const { directory, store } = await fixture()
  const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢晨间散步' }, signal())
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const held = withFileLock(join(directory, 'memories.json'), async () => { entered.resolve(undefined); await release.promise })
  await entered.promise
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => { now += 16_000; return now })
  try {
    await expect(store.commitOwner(plan.id, signal())).rejects.toThrow(/lock/u)
    expect(store.listApproved()).toEqual([])
  } finally {
    clock.mockRestore()
    release.resolve(undefined)
    await held
  }
  await expect(store.commitOwner(plan.id, signal())).resolves.toMatchObject({ write: { state: 'active' } })
  await expect(store.commitOwner(plan.id, signal())).rejects.toThrow(/consumed/u)
})

it('shows saved fact preferences in the Session overview and search result', async () => {
  const { directory } = await fixture()
  const store = await MemoryStore.open(directory)
  const preview = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户偏好薄荷茶' }, signal())
  const id = (await store.commitOwner(preview.id, signal())).write?.record?.id
  if (id === undefined) throw new Error('memory fixture failed to commit a record')
  const preference = await store.setOwnerPreference(id, { pinned: true, importance: 73 }, null, signal())
  const view = { sessionId: SessionId('preference-reader') }
  expect((await store.sessionOverview(view, 'all', 0, 0, 0, 0)).preferences).toEqual([preference])
  expect((await store.sessionOverview(view, 'all', 0, 0, 0, 0, { text: '薄荷茶', source: 'all' })).preferences).toEqual([preference])
  expect((await store.sessionOverview(view, 'session', 0, 0, 0, 0)).preferences).toEqual([])
})

it('notifies live readers after a committed write and releases an aborted reader', async () => {
  const { store } = await fixture()
  const controller = new AbortController()
  const changes = store.watchChanges(controller.signal)[Symbol.asyncIterator]()
  try {
    const before = await changes.next()
    const updated = changes.next()
    const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '我平常喜欢薄荷茶' }, signal())
    await store.commitOwner(plan.id, signal())
    await expect(updated).resolves.toMatchObject({ done: false, value: Number(before.value) + 1 })
    const stopped = changes.next()
    controller.abort()
    await expect(stopped).resolves.toMatchObject({ done: true })
  } finally { controller.abort() }
})

it('searches the whole owner library before pagination and keeps source distinct from usage scope', async () => {
  const { directory, store } = await fixture()
  for (let index = 0; index < 24; index++) {
    const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: `独立资料编号_${index}_内容` }, signal())
    await store.commitOwner(plan.id, signal())
  }
  const path = join(directory, 'memories.json'), document = parseMemories(JSON.parse(await readFile(path, 'utf8')))
  const [record] = document.records
  if (record === undefined) throw new Error('missing fixture record')
  record.source = { sessionId: SessionId('closed-root'), seqs: [1], detail: '对话原文', nature: 'reported' }
  await writeFile(path, JSON.stringify(document))
  const reopened = await MemoryStore.open(directory)
  const before = await readFile(path, 'utf8')
  expect(reopened.ownerOverview('all', 0, 0, 0, 0, { text: '_0_', source: 'all' })).toMatchObject({ approvedTotal: 1, approvedPages: 1 })
  const conversation = reopened.ownerOverview('global', 0, 0, 0, 0, { text: '', source: 'conversation' })
  expect(conversation.approved).toHaveLength(1)
  expect(conversation.approved[0]!.source).toMatchObject({ sessionId: 'closed-root' })
  expect(reopened.ownerOverview('global', 0, 0, 0, 0, { text: '', source: 'manual' }).approvedTotal).toBe(23)
  expect(reopened.ownerOverview('workspace', 0, 0, 0, 0, { text: '', source: 'manual' }).approvedTotal).toBe(0)
  expect(await readFile(path, 'utf8')).toBe(before)
})

it('filters current facts and audit history by category and history status', async () => {
  const { store } = await fixture()
  const first = await store.commitOwner(store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢乌龙茶' }, signal()).id, signal())
  await store.commitOwner(store.prepareOwner({ kind: 'remember', category: 'ai_background', text: '搭子喜欢窗边的绿植' }, signal()).id, signal())
  const old = first.write!.record!
  await store.commitOwner(store.prepareOwner({ kind: 'correct', id: old.id, text: '用户喜欢焙茶' }, signal()).id, signal())

  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', category: 'ai_background' })).toMatchObject({ approvedTotal: 1 })
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', category: 'user_fact' }).approved.map(record => record.text))
    .toEqual(['用户喜欢焙茶'])
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'superseded' })).toMatchObject({ historyTotal: 1 })
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'superseded' }).history.map(record => record.text))
    .toEqual(['用户喜欢乌龙茶'])
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'deleted' }).history).toEqual([])
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '乌龙茶', source: 'all' }).history).toHaveLength(1)
  expect(store.ownerOverview('all', 0, 0, 0, 0, { text: '绿植', source: 'all', historyStatus: 'superseded' }).history).toEqual([])
  expect(() => store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', category: 'unknown' as never }))
    .toThrow('invalid owner search')
  expect(() => store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'unknown' as never }))
    .toThrow('invalid owner search')
})

it('persists pin and importance as metadata without rewriting facts or upgrading the library', async () => {
  const { store, directory } = await fixture()
  const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢在清晨散步' }, signal())
  const saved = await store.commitOwner(plan.id, signal()), record = saved.write!.record!
  const before = await readFile(join(directory, 'memories.json'), 'utf8')
  const preference = await store.setOwnerPreference(record.id, { pinned: true, importance: 75 }, null, signal())
  expect(preference).toMatchObject({ factId: record.factId, pinned: true, importance: 75 })
  expect(await readFile(join(directory, 'memories.json'), 'utf8')).toBe(before)
  const reopened = await MemoryStore.open(directory)
  expect(reopened.ownerOverview('all', 0, 0, 0, 0).preferences).toEqual([preference])
  expect(JSON.parse(await readFile(join(directory, 'memory-preferences.json'), 'utf8'))).toHaveProperty('items', [preference])
})

it('rejects stale preference edits, invalid priority and updates to forgotten facts', async () => {
  const { store } = await fixture()
  const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢短句解释' }, signal())
  const saved = await store.commitOwner(plan.id, signal()), record = saved.write!.record!
  const first = await store.setOwnerPreference(record.id, { pinned: true }, null, signal())
  await expect(store.setOwnerPreference(record.id, { importance: 101 }, first, signal())).rejects.toThrow(/importance/u)
  await expect(store.setOwnerPreference(record.id, { importance: 50 }, null, signal())).rejects.toThrow(/变化|stale/u)
  const forget = store.prepareOwner({ kind: 'forget', ids: [record.id] }, signal())
  await store.commitOwner(forget.id, signal())
  await expect(store.setOwnerPreference(record.id, { pinned: false }, first, signal())).rejects.toThrow(/失效|不存在/u)
  expect(store.ownerOverview('all', 0, 0, 0, 0).preferences).toEqual([])
})
it('keeps format1 bytes on read and backs up the exact old file on first write', async () => {
  const { directory } = await fixture()
  const original = '{"format":1,"drafts":[],"records":[],"approvals":[],"evolutions":[],"cautious":false}\n'
  await writeFile(join(directory, 'memories.json'), original)
  const store = await MemoryStore.open(directory)
  store.ownerOverview('all', 0, 0, 0, 0)
  expect(await readFile(join(directory, 'memories.json'), 'utf8')).toBe(original)
  const plan = store.prepareOwner({ kind: 'cautious', enabled: true }, signal())
  await store.commitOwner(plan.id, signal())
  expect(await readFile(join(directory, 'memories.format1.backup.json'), 'utf8')).toBe(original)
})
it('cancels sensitive previews and rejects stale, replayed and aborted plans', async () => {
  const { store } = await fixture()
  const sensitive = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '我有糖尿病' }, signal())
  expect(sensitive.requiresConfirmation).toBe(true)
  store.cancelOwner(sensitive.id)
  await expect(store.commitOwner(sensitive.id, signal())).rejects.toThrow()
  const stale = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  const other = store.prepareOwner({ kind: 'cautious', enabled: true }, signal())
  await store.commitOwner(other.id, signal())
  await expect(store.commitOwner(other.id, signal())).rejects.toThrow()
  await expect(store.commitOwner(stale.id, signal())).rejects.toThrow(/变化|stale/)
  const controller = new AbortController()
  const aborted = store.prepareOwner({ kind: 'cautious', enabled: false }, controller.signal)
  controller.abort()
  await expect(store.commitOwner(aborted.id, signal())).rejects.toThrow()
  expect(store.ownerOverview('all', 0, 0, 0, 0).approved).toEqual([])
})
it('rejects forged owner privileges and credentials before any write', async () => {
  const { store } = await fixture()
  const forged = { kind: 'remember' as const, category: 'user_fact' as const, text: '我有糖尿病', confirmed: true }
  expect(() => store.prepareOwner(forged, signal())).toThrow()
  expect(() => store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '我的密码是 abc123456' }, signal())).toThrow()
})
it('corrects closed-session facts without changing their scope or model isolation', async () => {
  const { directory } = await fixture()
  const a = { kind: 'session' as const, sessionId: SessionId('closed-a') }
  const b = { kind: 'session' as const, sessionId: SessionId('closed-b') }
  // Existing real scope identities are admitted from stored records, never invented by the UI.
  const path = directory
  const legacy = await MemoryStore.open(path)
  for (const scope of [a, b]) await legacy.remember({ category: 'user_fact', text: scope === a ? '用户喜欢绿茶' : '用户喜欢红茶', scope, source: { sessionId: scope.sessionId, seqs: [1], detail: '真实历史来源', nature: 'reported' } }, { sessionId: scope.sessionId })
  const reopened = await MemoryStore.open(path)
  const old = reopened.ownerOverview('session', 0, 0, 0, 0).approved.find(r => r.scope.kind === 'session' && r.scope.sessionId === a.sessionId)!
  const p = reopened.prepareOwner({ kind: 'correct', id: old.id, text: '用户喜欢白茶' }, signal())
  const corrected = (await reopened.commitOwner(p.id, signal())).write!.record!
  expect(corrected.scope).toEqual(a)
  expect(corrected.source).toMatchObject({ kind: 'owner-ui', nature: 'reported' })
  expect(corrected.historyFrom).toContain(old.id)
  expect(reopened.listApproved({ sessionId: b.sessionId }).map(r => r.text)).toEqual(['用户喜欢红茶'])
  expect(reopened.listApproved()).toEqual([])
})
it('retains cautious drafts and applies approval and rejection in one decision', async () => {
  const { store } = await fixture()
  const run = async (command: Parameters<typeof store.prepareOwner>[0]) => {
    const p = store.prepareOwner(command, signal()); return store.commitOwner(p.id, signal())
  }
  await run({ kind: 'cautious', enabled: true })
  const first = await run({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' })
  const second = await run({ kind: 'remember', category: 'shared_experience', text: '共同整理过测试材料' })
  const approveIds = [first.write!.draft!.id], rejectIds = [second.write!.draft!.id]
  const p = store.prepareOwner({ kind: 'review', approveIds, rejectIds }, signal())
  expect(p.requiresConfirmation).toBe(true)
  await store.commitOwner(p.id, signal())
  expect(store.drafts()).toEqual([])
  expect(store.listApproved().map(r => r.text)).toEqual(['用户喜欢绿茶'])
  expect(store.approvals()).toHaveLength(1)
})
it('forgets dependency graphs and recent copies and undoes through new owner versions', async () => {
  const { directory } = await fixture()
  const store = await MemoryStore.open(directory)
  const view = { sessionId: SessionId('old-session') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '原用户表述', nature: 'reported' as const }
  const base = (await store.remember({ category: 'user_fact', text: '用户偏好绿茶', source, scope: { kind: 'global' } }, view)).record!
  const derived = (await store.remember({ category: 'shared_experience', text: '曾按绿茶偏好准备材料', source: { ...source, seqs: [2] }, derivedFrom: [base.id], scope: { kind: 'global' } }, view)).record!
  await store.appendRecent({ text: base.text, source, sharing: 'shared', memoryIds: [base.id] })
  const correction = store.prepareOwner({ kind: 'correct', id: base.id, text: '用户偏好白茶' }, signal())
  const next = (await store.commitOwner(correction.id, signal())).write!.record!
  const evo = store.ownerOverview('all', 0, 0, 0, 0).evolutions[0]!
  const undo = store.prepareOwner({ kind: 'undo', id: evo.id }, signal())
  const restored = (await store.commitOwner(undo.id, signal())).restored!
  expect(restored.some(r => r.historyFrom?.includes(base.id))).toBe(true)
  expect(restored.every(r => r.source.kind === 'owner-ui')).toBe(true)
  expect(store.get(next.id)).toBeUndefined()
  const restoredBase = restored.find(r => r.factId === base.factId)!
  const forget = store.prepareOwner({ kind: 'forget', ids: [restoredBase.id] }, signal())
  await store.commitOwner(forget.id, signal())
  expect(store.get(restoredBase.id)).toBeUndefined()
  expect(store.get(derived.id)).toBeUndefined()
  expect(store.renderRecent(view.sessionId, new Set())).toBe('')
  expect(JSON.parse(await readFile(join(directory, 'recent.json'), 'utf8'))).toHaveProperty('format', 1)
})
it('reopens owner sources inside drafts, approval snapshots and evolution history', async () => {
  const { directory, store } = await fixture()
  const run = async (command: Parameters<typeof store.prepareOwner>[0]) => {
    const p = store.prepareOwner(command, signal()); return store.commitOwner(p.id, signal())
  }
  const first = (await run({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' })).write!.record!
  await run({ kind: 'correct', id: first.id, text: '用户喜欢白茶' })
  await run({ kind: 'cautious', enabled: true })
  const draft = (await run({ kind: 'remember', category: 'shared_experience', text: '共同整理过测试材料' })).write!.draft!
  const remaining = (await run({ kind: 'remember', category: 'ai_background', text: '用户为AI设置了虚构旅行背景' })).write!.draft!
  const review = store.prepareOwner({ kind: 'review', approveIds: [draft.id], rejectIds: [] }, signal())
  expect(review.after).toEqual([draft])
  await store.commitOwner(review.id, signal())
  const reopened = await MemoryStore.open(directory)
  expect(reopened.drafts().map(r => r.id)).toEqual([remaining.id])
  expect(reopened.approvals()[0]!.drafts[0]!.source.kind).toBe('owner-ui')
  expect(reopened.ownerOverview('all', 0, 0, 0, 0).evolutions[0]!.before[0]!.source.kind).toBe('owner-ui')
  const raw = parseMemories(JSON.parse(await readFile(join(directory, 'memories.json'), 'utf8')))
  raw.format = 1
  await writeFile(join(directory, 'memories.json'), JSON.stringify(raw))
  await expect(MemoryStore.open(directory)).rejects.toThrow(/format2/)
})
it('previews all invalidated dependent facts and exact written versions', async () => {
  const { directory } = await fixture()
  const store = await MemoryStore.open(directory)
  const view = { sessionId: SessionId('history') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '历史用户输入', nature: 'reported' as const }
  const base = (await store.remember({ category: 'user_fact', text: '用户喜欢绿茶', source, scope: { kind: 'global' } }, view)).record!
  const dependent = (await store.remember({ category: 'shared_experience', text: '按绿茶偏好准备过材料', source: { ...source, seqs: [2] }, derivedFrom: [base.id], scope: { kind: 'global' } }, view)).record!
  const plan = store.prepareOwner({ kind: 'correct', id: base.id, text: '用户喜欢白茶' }, signal())
  expect(plan.before.map(r => r.id)).toEqual(expect.arrayContaining([base.id, dependent.id]))
  const result = await store.commitOwner(plan.id, signal())
  expect(plan.after).toEqual([result.write!.record])
})
it('rejects an external Store write and concurrent commits under the same file lock', async () => {
  const { directory, store } = await fixture()
  const stale = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  const otherStore = await MemoryStore.open(directory)
  await otherStore.setCautious(true)
  await expect(store.commitOwner(stale.id, signal())).rejects.toThrow(/变化/)
  const fresh = await MemoryStore.open(directory)
  const first = fresh.prepareOwner({ kind: 'cautious', enabled: false }, signal())
  const second = fresh.prepareOwner({ kind: 'remember', category: 'shared_experience', text: '共同整理测试材料' }, signal())
  const outcomes = await Promise.allSettled([fresh.commitOwner(first.id, signal()), fresh.commitOwner(second.id, signal())])
  expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(outcomes.filter(r => r.status === 'rejected')).toHaveLength(1)
  expect((await MemoryStore.open(directory)).cautious()).toBe(false)
})
it('does not let client mutations alter the Host preview or a later commit', async () => {
  const { store } = await fixture()
  const p = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  p.after[0]!.text = '客户端换掉正文'
  p.command = { kind: 'cautious', enabled: true }
  const saved = await store.commitOwner(p.id, signal())
  expect(saved.write!.record!.text).toBe('用户喜欢绿茶')
  expect(store.cautious()).toBe(false)
})
it('cleans only this forget graph and retains unrelated recent notes with valid restored history', async () => {
  const { directory } = await fixture()
  const store = await MemoryStore.open(directory), view = { sessionId: SessionId('retained-history') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '旧事件', nature: 'reported' as const }
  const base = (await store.remember({ category: 'user_fact', text: '用户喜欢绿茶', source, scope: { kind: 'global' } }, view)).record!
  const dependent = (await store.remember({ category: 'shared_experience', text: '准备过绿茶资料', source: { ...source, seqs: [2] }, scope: { kind: 'global' }, derivedFrom: [base.id] }, view)).record!
  const run = async (command: Parameters<typeof store.prepareOwner>[0]) => {
    const p = store.prepareOwner(command, signal()); return store.commitOwner(p.id, signal())
  }
  await run({ kind: 'correct', id: base.id, text: '用户喜欢白茶' })
  const evolution = store.ownerOverview('all', 0, 0, 0, 0).evolutions[0]!
  const restored = (await run({ kind: 'undo', id: evolution.id })).restored!
  const restoredDependency = restored.find(r => r.factId === dependent.factId)!
  await store.appendRecent({ text: '保留的独立近期事件', source: { ...source, seqs: [2] }, sharing: 'shared', memoryIds: [restoredDependency.id] })
  const unrelated = (await run({ kind: 'remember', category: 'ai_background', text: '用户设置的虚构旅行故事' })).write!.record!
  expect(store.renderRecent(view.sessionId, new Set())).toContain('保留的独立近期事件')
  await run({ kind: 'forget', ids: [unrelated.id] })
  expect(store.renderRecent(view.sessionId, new Set())).toContain('保留的独立近期事件')
})

it('commits owner previews when retrieval updates useCount/lastUsedAt, while still rejecting real content diffs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-owner-')); dirs.push(directory)
  const store = await MemoryStore.open(directory)
  const view = { sessionId: SessionId('cas-usage') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' as const }
  const target = (await store.remember(
    { category: 'user_fact', text: '用户喜欢抹茶拿铁', source, scope: { kind: 'global' } },
    view,
  )).record
  const other = (await store.remember(
    { category: 'user_fact', text: '用户使用双拼输入法', source: { ...source, seqs: [2] }, scope: { kind: 'global' } },
    view,
  )).record
  if (target === undefined || other === undefined) throw new Error('expected seeded records')

  const addPlan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢早起跑步' }, signal())
  const recalled = await store.recallDetailed('抹茶拿铁', view)
  expect(recalled.records[0]?.useCount).toBe(1)
  const latestLastUsedAt = recalled.records[0]?.lastUsedAt
  expect(latestLastUsedAt).toBeDefined()

  const saved = await store.commitOwner(addPlan.id, signal())
  expect(saved.write?.record?.text).toBe('用户喜欢早起跑步')
  const reopened = await MemoryStore.open(directory)
  expect(reopened.get(target.id)?.useCount).toBe(1)
  expect(reopened.get(target.id)?.lastUsedAt).toBe(latestLastUsedAt)

  // Updating target itself after recall refreshes its usage stats and still commits cleanly while preserving stats.
  const correctPlan = reopened.prepareOwner({ kind: 'correct', id: target.id, text: '用户喜欢冰抹茶拿铁' }, signal())
  await reopened.recallDetailed('抹茶', view)
  const corrected = await reopened.commitOwner(correctPlan.id, signal())
  expect(corrected.write?.record?.text).toBe('用户喜欢冰抹茶拿铁')
  const afterCorrect = await MemoryStore.open(directory)
  const supersededTarget = afterCorrect.history(view).find(row => row.id === target.id)
  expect(supersededTarget?.useCount).toBe(2)

  // Real content modifications (e.g. another store changing text or adding/deleting records) still reject with conflict.
  const conflictPlan = afterCorrect.prepareOwner({ kind: 'forget', ids: [other.id] }, signal())
  const externalStore = await MemoryStore.open(directory)
  await externalStore.remember(
    { category: 'user_fact', text: '并发新增的真实内容', source: { ...source, seqs: [3] }, scope: { kind: 'global' } },
    view,
  )
  await expect(afterCorrect.commitOwner(conflictPlan.id, signal())).rejects.toThrow(/内容已变化/)
})
