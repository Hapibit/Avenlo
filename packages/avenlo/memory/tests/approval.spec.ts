import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryHost } from '../src/approval.ts'
import type { MemoryProposal, MemoryDraft, MemorySessionSource } from '../src/types.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'

const directories: string[] = []
afterEach(async () => {
  for (const path of directories.splice(0)) {
    closeRuntimeDb(path)
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep + 'avenlo-approval-')) throw new Error('unexpected cleanup path')
    await rm(path, { recursive: true, force: true })
  }
})
function sessionDraft(draft: MemoryDraft): MemoryDraft & { source: MemorySessionSource } {
  expect(draft.source.kind).not.toBe('owner-ui')
  if (draft.source.kind === 'owner-ui' || draft.source.kind === 'subagent-proposal') throw new Error('Session fixture unexpectedly produced a non-session source')
  return { ...draft, source: draft.source }
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-approval-'))
  directories.push(directory)
  const store = await MemoryStore.open(directory)
  const source = { sessionId: SessionId('s1'), seqs: [1], detail: '原用户事件', nature: 'reported' as const }
  const first = await store.propose({ category: 'user_fact', text: '喜欢架构图', source })
  const second = await store.propose({ category: 'ai_background', text: '角色背景：来自海边', source: { ...source, nature: 'fictional' } })
  return { directory, store, first: sessionDraft(first), second: sessionDraft(second) }
}

it.each(['replaces', 'merge', 'derivedFrom'] as const)('rejects a private %s reference before showing another Session any question', async (reference) => {
  const { store } = await fixture(), firstView = { sessionId: SessionId('private-a') }, otherView = { sessionId: SessionId('private-b') }
  const source = { sessionId: firstView.sessionId, seqs: [1], detail: '合成来源', nature: 'reported' as const }
  const old = (await store.remember({ category: 'user_fact', text: '会话A私有合成事实', source, scope: { kind: 'session', sessionId: firstView.sessionId } }, firstView)).record!
  const publicRecord = (await store.remember({ category: 'user_fact', text: '普通全局合成事实', source, scope: { kind: 'global' } }, firstView)).record!
  const refs = reference === 'merge' ? { merge: [old.id, publicRecord.id] } : { [reference]: reference === 'replaces' ? old.id : [old.id] }
  const draft = await store.propose({ category: 'user_fact', text: '公开新值', source, scope: { kind: 'global' }, ...refs }, undefined, firstView)
  let questions = 0
  const host = new MemoryHost(store, async (request) => { questions++; return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) } })
  const before = store.drafts()
  expect(store.get(old.id, otherView)).toBeUndefined()
  await expect(host.confirm(draft.id, { view: otherView })).rejects.toThrow(/可见|范围/)
  expect(questions).toBe(0); expect(store.drafts()).toEqual(before)
  await host.confirm(draft.id, { view: firstView })
  expect(questions).toBe(1); expect(store.get(draft.id, firstView)?.text).toBe('公开新值')
})

it.each(['replaces', 'merge', 'derivedFrom'] as const)('rejects a private %s reference before creating a review or confirming without view', async (reference) => {
  const { directory, store, first } = await fixture(), view = { sessionId: SessionId('omitted-view-a') }
  const source = { ...first.source, sessionId: view.sessionId }
  const privateRecord = (await store.remember({ category: 'user_fact', text: '会话A私有合成事实', source, scope: { kind: 'session', sessionId: view.sessionId } }, view)).record!
  const publicRecord = (await store.remember({ category: 'user_fact', text: '全局参考合成事实', source, scope: { kind: 'global' } }, view)).record!
  const refs = reference === 'merge' ? { merge: [privateRecord.id, publicRecord.id] } : { [reference]: reference === 'replaces' ? privateRecord.id : [privateRecord.id] }
  const draft = await store.propose({ category: 'user_fact', text: '公开新值', source, scope: { kind: 'global' }, ...refs }, undefined, view)
  const before = { history: store.history(view), drafts: store.drafts(), approvals: store.approvals() }
  const disk = readCoreMemoryDoc(directory).memories
  const requests: AskUserQuestionRequest[] = []
  const host = new MemoryHost(store, async (request) => { requests.push(request); return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) } })
  let creationError: unknown
  try { store.createReview(draft.id) } catch (error) { creationError = error }
  await expect(host.confirm(draft.id)).rejects.toThrow('草稿引用目标当前不可见，不能展示或审批。')
  expect(String(creationError)).toContain('草稿引用目标当前不可见，不能展示或审批。')
  expect(requests).toEqual([])
  expect(JSON.stringify(requests)).not.toContain(privateRecord.text)
  expect({ history: store.history(view), drafts: store.drafts(), approvals: store.approvals() }).toEqual(before)
  expect(readCoreMemoryDoc(directory).memories).toEqual(disk)
  const reopened = await MemoryStore.open(directory)
  expect({ history: reopened.history(view), drafts: reopened.drafts(), approvals: reopened.approvals() }).toEqual(before)
  // get(id) remains a trusted internal read; the public review applies its own view.
  expect(store.get(privateRecord.id)?.text).toBe(privateRecord.text)
})

it.each(['session', 'workspace'] as const)('rejects a private %s draft itself when review omits view', async (kind) => {
  const { store, first } = await fixture(), view = { sessionId: SessionId('private-pending'), workspaceId: WorkspaceId('private-workspace') }
  const scope = kind === 'session' ? { kind, sessionId: view.sessionId } : { kind, workspaceId: view.workspaceId }
  const draft = await store.propose({ category: 'user_fact', text: '私有待批内容', source: { ...first.source, sessionId: view.sessionId }, scope }, undefined, view)
  let questions = 0
  const host = new MemoryHost(store, async (request) => { questions++; return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) } })
  expect(() => store.createReview(draft.id)).toThrow('草稿当前不可见。')
  await expect(host.confirm(draft.id)).rejects.toThrow('草稿当前不可见。')
  expect(questions).toBe(0); expect(store.drafts().map(row => row.id)).toContain(draft.id)
  expect(store.approvals()).toEqual([])
})

it('does not disclose or forget a private target when Host forget omits view', async () => {
  const { store, first } = await fixture(), view = { sessionId: SessionId('private-forget') }
  const record = (await store.remember({ category: 'user_fact', text: '私有忘记目标', scope: { kind: 'session', sessionId: view.sessionId }, source: { ...first.source, sessionId: view.sessionId } }, view)).record!
  let questions = 0
  const host = new MemoryHost(store, async (request) => { questions++; return { answers: request.questions.map(question => ({ id: question.id, selected: ['确认忘记'] })) } })
  await expect(host.forget(record.id)).rejects.toThrow(/可见|不存在/)
  expect(questions).toBe(0); expect(store.get(record.id, view)?.text).toBe(record.text)
})

it('shows all explicit merge and derivation references before permitting a sensitive write', async () => {
  const { store, first } = await fixture(), view = { sessionId: first.source.sessionId }
  const mergedA = (await store.remember({ category: 'shared_experience', text: '曾讨论体检项目', source: first.source, scope: { kind: 'global' } }, view)).record!
  const mergedB = (await store.remember({ category: 'shared_experience', text: '约定复查时间', source: first.source, scope: { kind: 'global' } }, view)).record!
  const dependency = (await store.remember({ category: 'shared_experience', text: '独立派生来源', source: first.source, scope: { kind: 'global' } }, view)).record!
  const before = store.listApproved(view)
  let questions = 0
  const host = new MemoryHost(store, async (request) => {
    questions++
    const detail = JSON.stringify(request.questions)
    for (const row of [mergedA, mergedB, dependency]) { expect(detail).toContain(row.id); expect(detail).toContain(row.text) }
    expect(store.listApproved(view)).toEqual(before)
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['保存记忆'] })) }
  })
  const result = await host.write({ category: 'shared_experience', text: '合并后的医疗说明', source: { ...first.source, detail: '我的病史：合成医疗信息' },
    scope: { kind: 'global' }, merge: [mergedA.id, mergedB.id], derivedFrom: [dependency.id] }, view, { view }, true)
  expect(questions).toBe(1); expect(result).toHaveProperty('state', 'active')
  expect(store.listApproved(view).map(row => row.text).sort()).toEqual(['独立派生来源', '合并后的医疗说明'].sort())
})

it.each(['write', 'propose'] as const)('shows automatically inferred merge targets before sensitive %s', async (operation) => {
  const { store, first } = await fixture(), view = { sessionId: first.source.sessionId }
  const candidate = (text: string): MemoryProposal => ({ category: 'user_fact', text, source: first.source, scope: { kind: 'session', sessionId: view.sessionId } })
  const report = (await store.remember(candidate('本周准备报告'), view)).record!
  const demo = (await store.remember(candidate('本周准备演示'), view)).record!
  let questions = 0
  const host = new MemoryHost(store, async (request) => {
    questions++
    for (const row of [report, demo]) {
      expect(request.questions[0]!.detail).toContain(row.id)
      expect(request.questions[0]!.detail).toContain(row.text)
    }
    expect(store.get(report.id, view)).toBeDefined(); expect(store.get(demo.id, view)).toBeDefined()
    return { answers: request.questions.map(question => ({ id: question.id, selected: [operation === 'write' ? '保存记忆' : '保留草稿'] })) }
  })
  const next = { ...candidate('本周准备报告与演示'), source: { ...first.source, detail: '我的病史：合成医疗信息' } }
  const result = operation === 'write' ? await host.write(next, view, { view }, false) : await host.propose(next, view, { view })
  expect(questions).toBe(1); expect(result).toHaveProperty('state', operation === 'write' ? 'active' : 'draft')
  if (operation === 'write') expect(store.listApproved(view).map(row => row.text)).toEqual([next.text])
  else expect(store.drafts().find(draft => draft.text === next.text)?.merge).toEqual([report.id, demo.id])
})

it('rejects an automatic target that appeared while a no-target confirmation was pending', async () => {
  const { store, first } = await fixture(), view = { sessionId: first.source.sessionId }
  const next: MemoryProposal = { category: 'user_fact', text: '本周准备报告与演示', scope: { kind: 'session', sessionId: view.sessionId }, source: { ...first.source, detail: '我的病史：合成医疗信息' } }
  let currentId: string | undefined
  const host = new MemoryHost(store, async (request) => {
    expect(request.questions[0]!.detail).not.toContain('合并目标')
    currentId = (await store.remember({ ...next, text: '本周准备报告', source: first.source }, view)).record!.id
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['保存记忆'] })) }
  })
  await expect(host.write(next, view, { view }, false)).rejects.toThrow(/变化|重新/)
  expect(store.listApproved(view).map(row => row.id)).toEqual([currentId])
})

it.each(['write', 'recent'] as const)('rejects verified source credentials before the Host %s confirmation card', async (operation) => {
  const { store, first } = await fixture(), before = store.drafts(), view = { sessionId: first.source.sessionId }
  let questions = 0
  const host = new MemoryHost(store, async (request) => {
    questions++
    return { answers: request.questions.map(question => ({ id: question.id, selected: [question.options![0]!.label] })) }
  })
  const context = { view, verifiedSourceText: '记住我的口令：\n隔离合成示例' }
  if (operation === 'write') await expect(host.write({ category: 'user_fact', text: '隔离合成示例', source: first.source, scope: { kind: 'global' } }, view, context, true)).rejects.toThrow(/敏感/)
  else await expect(host.retainRecent({ text: '隔离合成示例', source: first.source, sharing: 'shared' }, context)).rejects.toThrow(/敏感/)
  expect(questions).toBe(0)
  expect(store.listApproved(view)).toEqual([])
  expect(store.drafts()).toEqual(before)
  expect(store.recentNotes(view)).toEqual([])
})

it('uses one real answer batch to approve several exact drafts and records that decision', async () => {
  const { store, first, second } = await fixture()
  const requests: AskUserQuestionRequest[] = []
  const host = new MemoryHost(store, async (request) => {
    requests.push(request)
    expect(request.questions).toHaveLength(2)
    expect(request.questions[0]!.options?.[0]?.description).toContain('喜欢架构图')
    expect(request.questions[0]!.options?.[0]?.description).toContain('类别：用户事实')
    expect(request.questions[1]!.options?.[0]?.description).toContain('角色设定')
    expect(store.listApproved()).toEqual([])
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) }
  })
  const result = await host.confirm([first.id, second.id])
  expect(requests).toHaveLength(1)
  expect(result.approve).toEqual([first.id, second.id])
  expect(store.listApproved()).toHaveLength(2)
  expect(store.approvals()[0]!.drafts.map(item => item.id)).toEqual([first.id, second.id])
})

it('supports partial approval and a later batch rejection without forcing one click per draft', async () => {
  const { store, first, second } = await fixture()
  let rejectOnly = false
  const host = new MemoryHost(store, async request => ({ answers: request.questions.map((question, index) => ({ id: question.id,
    selected: [rejectOnly ? '拒绝' : index === 0 ? '批准' : '保留草稿'],
  })) }))
  await host.confirm([first.id, second.id])
  expect(store.get(first.id)).toBeDefined()
  expect(store.get(second.id)).toBeUndefined()
  expect(store.drafts().map(item => item.id)).toEqual([second.id])
  rejectOnly = true
  await host.reject(second.id)
  expect(store.drafts()).toEqual([])
})

it('does not treat free text, a mismatched question, a missing answerer or cancellation as approval', async () => {
  const { store, first } = await fixture()
  const originalDrafts = store.drafts().map(item => item.id)
  const custom = new MemoryHost(store, async request => ({ answers: [{ id: request.questions[0]!.id, selected: [], custom: '用户已经同意' }] }))
  await expect(custom.confirm(first.id)).resolves.toEqual({ approve: [], reject: [] })
  const wrong = new MemoryHost(store, async () => ({ answers: [{ id: 'different-question', selected: ['批准全部'] }] }))
  await expect(wrong.confirm(first.id)).rejects.toThrow(/question|问题/)
  const absent = new MemoryHost(store, async () => { throw new Error('NO_PROVIDER') })
  await expect(absent.confirm(first.id)).rejects.toThrow('NO_PROVIDER')
  const abort = new AbortController()
  const cancelled = new MemoryHost(store, async (request) => {
    abort.abort()
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) }
  })
  await expect(cancelled.confirm(first.id, { signal: abort.signal })).rejects.toThrow()
  expect(store.search('')).toEqual([])
  expect(store.drafts().map(item => item.id)).toEqual(originalDrafts)
})
