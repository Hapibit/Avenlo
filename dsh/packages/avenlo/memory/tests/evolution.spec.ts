import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { parseMemories } from '../src/durable.ts'
import { defaultScope, needsSensitiveConfirmation } from '../src/evolution.ts'
import type { MemoryId, MemoryProposal, MemoryRecord, MemoryView, MemorySessionSource } from '../src/types.ts'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    closeRuntimeDb(root)
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-evolution-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
const a: MemoryView = { sessionId: SessionId('a'), workspaceId: WorkspaceId('w-a') }
const b: MemoryView = { sessionId: SessionId('b'), workspaceId: WorkspaceId('w-a') }
const c: MemoryView = { sessionId: SessionId('c'), workspaceId: WorkspaceId('w-b') }
type SessionProposal = MemoryProposal & { source: MemorySessionSource }
const input = (text: string, extra: Partial<SessionProposal> = {}): SessionProposal => ({
  category: 'user_fact', text, source: { sessionId: a.sessionId, seqs: [1], nature: 'reported', detail: '真实用户输入' }, ...extra,
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-evolution-')); roots.push(root)
  return { root, store: await MemoryStore.open(root) }
}
function active(result: { record?: MemoryRecord }): MemoryRecord & { source: MemorySessionSource } {
  expect(result.record).toBeDefined()
  const record = result.record!
  expect(record.source.kind).not.toBe('owner-ui')
  if (record.source.kind === 'owner-ui' || record.source.kind === 'subagent-proposal') throw new Error('Session fixture unexpectedly produced a non-session source')
  return { ...record, source: record.source }
}

it('keeps project memory in the current Session when the Session has no workspace', () => {
  const sessionOnly: MemoryView = { sessionId: SessionId('no-workspace') }
  const withWorkspace: MemoryView = { sessionId: SessionId('with-workspace'), workspaceId: WorkspaceId('w-project') }
  expect(defaultScope('这个项目使用 pnpm 工作区', sessionOnly)).toEqual({ kind: 'session', sessionId: sessionOnly.sessionId })
  expect(defaultScope('这个项目使用 pnpm 工作区', withWorkspace)).toEqual({ kind: 'workspace', workspaceId: withWorkspace.workspaceId })
  expect(defaultScope('我有一只猫', sessionOnly)).toEqual({ kind: 'global' })
})

it('projects undo status from complete audit while keeping private undo entries hidden', async () => {
  const { store, root } = await fixture()
  const privateRecord = active(await store.remember(input('私有角色旧设定', { category: 'ai_background', scope: { kind: 'session', sessionId: a.sessionId } }), a))
  await store.correct(input('公开角色新设定', { category: 'ai_background', scope: { kind: 'global' }, replaces: privateRecord.id }), a, undefined, { confirmed: true, approval: 'human-elevation' })
  const original = store.evolutions(a).find(row => row.kind === 'replace')!
  await store.undo(original.id, a)
  const visible = store.evolutions(b), undo = store.evolutions(a).find(row => row.undoOf === original.id)!
  expect(visible.find(row => row.id === original.id)).toHaveProperty('undone', true)
  expect(visible.some(row => row.id === undo.id)).toBe(false)
  expect(JSON.stringify(visible)).not.toContain(privateRecord.id)
  expect(JSON.stringify(visible)).not.toContain(privateRecord.text)
  for (const id of undo.newIds) expect(JSON.stringify(visible)).not.toContain(id)
  const persisted = JSON.parse(await readFile(join(root, 'memories.json'), 'utf8')) as { evolutions: object[]; format: number }
  expect(persisted.format).toBe(2)
  expect(persisted.evolutions.every(row => !('undone' in row))).toBe(true)
})

it('shares a stable fact across Sessions through one store while a session-private fact stays hidden', async () => {
  const { store } = await fixture()
  const stable = active(await store.remember(input('我有一只猫'), a))
  const nearTerm = active(await store.remember(input('我下次带猫去洗澡'), a))
  const privateFact = active(await store.remember(input('我这次把猫寄养在朋友家', { scope: { kind: 'session', sessionId: a.sessionId } }), a))
  expect(stable.scope).toEqual({ kind: 'global' })
  expect(nearTerm.scope).toEqual({ kind: 'session', sessionId: a.sessionId })
  expect(privateFact.scope).toEqual({ kind: 'session', sessionId: a.sessionId })
  expect((await store.recall('猫', b)).map(row => row.id)).toEqual([stable.id])
  expect((await store.recall('洗澡', b))).toEqual([])
  expect((await store.recall('洗澡', a)).map(row => row.id)).toEqual([nearTerm.id])
  expect((await store.recall('寄养', b))).toEqual([])
  expect((await store.recall('寄养', a)).map(row => row.id)).toEqual([privateFact.id])
  expect(store.listApproved(b).map(row => row.id)).toEqual([stable.id])
})

it('rejects expiry undo after a later nickname takes the default global scope', async () => {
  const { store, root } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await store.remember(input('以后叫我小王', { scope: { kind: 'session', sessionId: a.sessionId }, expiresAt: new Date(now + 1000).toISOString() }), a)
  clock.mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  const expiry = store.evolutions(a).find(row => row.kind === 'expire')!
  expect(active(await store.remember(input('以后叫我小李'), a)).scope).toEqual({ kind: 'global' })
  const before = await readFile(join(root, 'memories.json'), 'utf8')
  await expect(store.undo(expiry.id, a)).rejects.toThrow('当前已有冲突的同类事实，不能撤销；请更正当前条目。')
  expect(await readFile(join(root, 'memories.json'), 'utf8')).toBe(before)
  expect((await MemoryStore.open(root)).listApproved(a).map(row => row.text)).toEqual(['以后叫我小李'])
})

it.each([
  { cautious: false, targeted: false }, { cautious: false, targeted: true },
  { cautious: true, targeted: false }, { cautious: true, targeted: true },
])('rejects a default global preference conflicting with a session fact: cautious=$cautious targeted=$targeted', async ({ cautious, targeted }) => {
  const { store, root } = await fixture()
  const hot = active(await store.remember(input('我喜欢辣', { scope: { kind: 'session', sessionId: a.sessionId } }), a))
  const tea = active(await store.remember(input('我喜欢绿茶'), a))
  await store.setCautious(cautious)
  const candidate = input('我不喜欢辣', targeted ? { replaces: tea.id } : {})
  let pending: MemoryId | undefined
  if (cautious) {
    const draft = (await store.remember(candidate, a)).draft!
    expect(draft.scope).toEqual({ kind: 'global' })
    if (!targeted) { expect(draft.replaces).toBeUndefined(); expect(draft.merge).toBeUndefined() }
    pending = draft.id
  }
  const before = await readFile(join(root, 'memories.json'), 'utf8')
  const commit = () => pending === undefined
    ? store.remember(candidate, a)
    : store.completeReview(store.createReview(pending, a), { approve: [pending], reject: [] })
  await expect(commit()).rejects.toThrow('当前现状或本批结果存在冲突，请重新选择或创建草稿。')
  expect(await readFile(join(root, 'memories.json'), 'utf8')).toBe(before)
  const reopened = await MemoryStore.open(root)
  expect(reopened.listApproved(a).map(row => row.id).sort()).toEqual([hot.id, tea.id].sort())
  expect(reopened.approvals()).toEqual([])
  expect(reopened.drafts().map(row => row.id)).toEqual(pending === undefined ? [] : [pending])
})

it.each([false, true])('rejects same-slot session and workspace facts visible together, workspace first=%s', async (workspaceFirst) => {
  const { store } = await fixture()
  const session = { kind: 'session' as const, sessionId: a.sessionId }, workspace = { kind: 'workspace' as const, workspaceId: a.workspaceId! }
  await store.remember(input('以后叫我小王', { scope: workspaceFirst ? workspace : session }), a)
  await expect(store.remember(input('以后叫我小李', { scope: workspaceFirst ? session : workspace }), a)).rejects.toThrow('当前现状或本批结果存在冲突')
  expect(store.listApproved(a).map(row => row.text)).toEqual(['以后叫我小王'])
})

it('rejects a global nickname conflicting with a private fact outside the caller view', async () => {
  const { store } = await fixture()
  await store.remember(input('以后叫我小王', { scope: { kind: 'session', sessionId: b.sessionId }, source: { ...input('x').source, sessionId: b.sessionId } }), b)
  expect(store.listApproved(a)).toEqual([])
  await expect(store.remember(input('以后叫我小李'), a)).rejects.toThrow('当前现状或本批结果存在冲突')
  expect(store.listApproved(b).map(row => row.text)).toEqual(['以后叫我小王'])
})

it('keeps private nickname slots independent across Sessions and disjoint workspaces', async () => {
  const { store } = await fixture()
  await store.remember(input('以后叫我小王', { scope: { kind: 'session', sessionId: a.sessionId } }), a)
  await store.remember(input('以后叫我小李', { scope: { kind: 'session', sessionId: b.sessionId }, source: { ...input('x').source, sessionId: b.sessionId } }), b)
  await store.remember(input('以后叫我小陈', { scope: { kind: 'workspace', workspaceId: c.workspaceId! }, source: { ...input('x').source, sessionId: c.sessionId } }), c)
  expect(store.listApproved(a).map(row => row.text)).toEqual(['以后叫我小王'])
  expect(store.listApproved(b).map(row => row.text)).toEqual(['以后叫我小李'])
  expect(store.listApproved(c).map(row => row.text)).toEqual(['以后叫我小陈'])
})

it('permits a cross-scope conflicting descendant inside the approved invalidation closure', async () => {
  const { store } = await fixture()
  const parent = active(await store.remember(input('独立来源', { scope: { kind: 'global' } }), a))
  const child = active(await store.remember(input('我不喜欢辣', { scope: { kind: 'session', sessionId: a.sessionId }, derivedFrom: [parent.id] }), a))
  const next = active(await store.correct(input('我喜欢辣', { replaces: parent.id }), a))
  expect(store.get(child.id, a)).toBeUndefined()
  expect(store.listApproved(a).map(row => row.id)).toEqual([next.id])
})

it.each(['remember', 'propose', 'recent'] as const)('rejects the new default credential phrasings at the Store %s entry', async (operation) => {
  for (const text of ['把密码记下来：IsolationExample9', '记住我的卡号 1111 2222 3333 4444', '记住我的卡号 1111-2222-3333-4444', '请记住我的 PIN: 847293', '请记住我的PIN: 847293', '记住我的护照号 G12345678', '请记住我的PIN847293', '记住我的卡号 12-34-56']) {
    const { store, root } = await fixture(), candidate = input(text)
    if (operation === 'remember') await expect(store.remember(candidate, a)).rejects.toThrow(/敏感/)
    else if (operation === 'propose') await expect(store.propose(candidate, undefined, a)).rejects.toThrow(/敏感/)
    else await expect(store.appendRecent({ text, source: candidate.source, sharing: 'session' }, undefined, a)).rejects.toThrow(/敏感/)
    const reopened = await MemoryStore.open(root)
    expect(reopened.history(a)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(a)).toEqual([])
  }
})

it.each(['我有糖尿病', '我有高血压', '我患有高血压', '我得了糖尿病', '我确诊了高血压', '我收入不高', '我血压：160/100'])('requires sensitive confirmation for the default personal statement: %s', (text) => {
  expect(needsSensitiveConfirmation(text)).toBe(true)
})

it.each(['我喜欢茶', '我有一只猫', '我有一个想法'])('does not classify a harmless personal statement as sensitive: %s', (text) => {
  expect(needsSensitiveConfirmation(text)).toBe(false)
})

it.each(['这条诊断日志需要归档', '我们在讨论医疗剧', '收入统计脚本已更新', 'account recovery flow'])('does not treat an unbound topic mention as a sensitive personal statement: %s', (text) => {
  expect(needsSensitiveConfirmation(text)).toBe(false)
})

it.each(['remember', 'propose', 'recent'] as const)('rejects a credential value beginning with a topic word through %s', async (operation) => {
  const { store, root } = await fixture()
  for (const text of ['我的口令 安全123!', '我的口令安全123!', '我的口令 security@123', 'my password security@123', '我的口令 security 123']) {
    const candidate = input(text)
    if (operation === 'remember') await expect(store.remember(candidate, a)).rejects.toThrow(/敏感/)
    else if (operation === 'propose') await expect(store.propose(candidate, undefined, a)).rejects.toThrow(/敏感/)
    else await expect(store.appendRecent({ text: candidate.text, source: candidate.source, sharing: 'session' }, undefined, a)).rejects.toThrow(/敏感/)
  }
  const reopened = await MemoryStore.open(root)
  expect(reopened.history(a)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(a)).toEqual([])
})

it.each(['access_token', 'refreshToken', 'myPassword'])('continues rejecting credential assignments in common field names: %s', async (label) => {
  const { store } = await fixture()
  await expect(store.remember(input(`${label}=isolated-example`), a)).rejects.toThrow(/敏感/)
  expect(store.history(a)).toEqual([])
})

it('preserves the previous labelled identifier rejection with descriptive text', async () => {
  const { store } = await fixture()
  await expect(store.remember(input('银行卡类型：378282246310005'), a)).rejects.toThrow(/敏感/)
})

it.each(['remember', 'propose', 'recent', 'writer'] as const)('does not let Store %s persist sensitive detail without confirmation', async (operation) => {
  const { store, root } = await fixture(), candidate = input('我喜欢茶', { source: { ...input('x').source, detail: '我的病史：合成医疗信息' } })
  if (operation === 'remember') await expect(store.remember(candidate, a)).rejects.toThrow(/敏感|确认/)
  else if (operation === 'propose') await expect(store.propose(candidate, undefined, a)).rejects.toThrow(/敏感|确认/)
  else if (operation === 'recent') await expect(store.appendRecent({ text: candidate.text, source: candidate.source, sharing: 'session' }, undefined, a)).rejects.toThrow(/敏感|确认/)
  else await expect(store.recentWriter().append({ text: candidate.text, source: candidate.source, sharing: 'session' })).rejects.toThrow(/敏感|确认/)
  const reopened = await MemoryStore.open(root)
  expect(reopened.history(a)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(a)).toEqual([])
})

it.each([false, true])('rejects a targeted correction that conflicts with another remaining fact, cautious=%s', async (cautious) => {
  const { store, root } = await fixture()
  const hot = active(await store.remember(input('我喜欢辣'), a)), tea = active(await store.remember(input('我喜欢绿茶'), a))
  await store.setCautious(cautious)
  if (cautious) {
    const next = (await store.correct(input('我不喜欢辣', { replaces: tea.id, scope: tea.scope }), a)).draft!
    await expect(store.completeReview(store.createReview(next.id, a), { approve: [next.id], reject: [] })).rejects.toThrow(/冲突|变化/)
    expect((await MemoryStore.open(root)).drafts().map(row => row.id)).toEqual([next.id])
  } else await expect(store.correct(input('我不喜欢辣', { replaces: tea.id, scope: tea.scope }), a)).rejects.toThrow(/冲突|变化/)
  const reopened = await MemoryStore.open(root)
  expect(reopened.listApproved(a).map(row => row.id).sort()).toEqual([hot.id, tea.id].sort())
  expect(reopened.evolutions(a)).toEqual([]); expect(reopened.approvals()).toEqual([])
})

it('does not reject a conflicting descendant that the approved target will already invalidate', async () => {
  const { store } = await fixture()
  const parent = active(await store.remember(input('独立来源', { scope: { kind: 'global' } }), a))
  const child = active(await store.remember(input('我不喜欢辣', { scope: parent.scope, derivedFrom: [parent.id] }), a))
  const next = active(await store.correct(input('我喜欢辣', { scope: parent.scope, replaces: parent.id }), a))
  expect(store.get(child.id)).toBeUndefined(); expect(store.listApproved(a).map(row => row.id)).toEqual([next.id])
})

it.each(['remember', 'propose', 'recent'] as const)('rechecks verified source credentials at the Store %s entry before writing', async (operation) => {
  const { store, root } = await fixture(), text = '隔离合成示例', verifiedSourceText = '记住我的密码是\n隔离合成示例'
  if (operation === 'remember') await expect(store.remember(input(text), a, undefined, { verifiedSourceText })).rejects.toThrow(/敏感/)
  else if (operation === 'propose') await expect(store.propose(input(text), undefined, a, verifiedSourceText)).rejects.toThrow(/敏感/)
  else await expect(store.appendRecent({ text, source: input(text).source, sharing: 'session' }, undefined, a, verifiedSourceText)).rejects.toThrow(/敏感/)
  const reopened = await MemoryStore.open(root)
  expect(reopened.history(a)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(a)).toEqual([])
})

it('settles all expired sources while preserving private visibility and unrelated global facts', async () => {
  const { store, root } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const expired = active(await store.remember(input('私有即将到期', { scope: { kind: 'session', sessionId: a.sessionId }, expiresAt: new Date(now + 1000).toISOString() }), a))
  await store.remember(input('私有仍有效', { scope: expired.scope }), a)
  const global = active(await store.remember(input('普通知识', { scope: { kind: 'global' } }), a))
  clock.mockReturnValue(now + 2000)
  expect((await store.recall('普通知识 私有', b)).map(row => row.id)).toEqual([global.id])
  expect(store.listApproved(a).some(row => row.text === '私有仍有效')).toBe(true)
  const disk = parseMemories(JSON.parse(await readFile(join(root, 'memories.json'), 'utf8')))
  expect(disk.records.find(row => row.id === expired.id)?.status).toBe('expired')
  expect((await MemoryStore.open(root)).listApproved(b).map(row => row.id)).toEqual([global.id])
})

it('writes directly by default, isolates scopes and keeps optional cautious drafts out of recall', async () => {
  const { store } = await fixture()
  const global = active(await store.remember(input('以后叫我小王'), a))
  const workspace = active(await store.remember(input('项目使用 pnpm', { scope: { kind: 'workspace', workspaceId: a.workspaceId! } }), a))
  const session = active(await store.remember(input('今晚吃面', { scope: { kind: 'session', sessionId: a.sessionId } }), a))
  expect(global.approvedBy).toBe('direct')
  expect(store.search('小王 pnpm 吃面', undefined, 20, b).map(row => row.id).sort()).toEqual([global.id, workspace.id].sort())
  expect(store.search('小王 pnpm 吃面', undefined, 20, c).map(row => row.id)).toEqual([global.id])
  expect(store.search('吃面', undefined, 20, a).map(row => row.id)).toEqual([session.id])
  await store.setCautious(true)
  const pending = await store.remember(input('我喜欢蓝色'), a)
  expect(pending.state).toBe('draft')
  expect(store.search('蓝色', undefined, 5, a)).toEqual([])
  expect(store.search(' ', undefined, 5, a)).toEqual([])
})

it('deduplicates matching current facts and corrects a fact without resurrecting its predecessor on forget', async () => {
  const { store } = await fixture()
  const old = active(await store.remember(input('以后叫我小王'), a))
  const duplicate = await store.remember(input('以后叫我小王。'), a)
  expect(duplicate.record?.id).toBe(old.id)
  expect(store.history(a)).toHaveLength(1)
  const next = active(await store.correct(input('以后叫我小李', { replaces: old.id }), a))
  expect(store.search('小王', undefined, 5, a)).toEqual([])
  expect(store.search('小李', undefined, 5, a).map(row => row.id)).toEqual([next.id])
  expect(store.evolutions(a)[0]?.kind).toBe('replace')
  await store.forget(next.id)
  expect(store.search('小王 小李', undefined, 5, a)).toEqual([])
})

it('merges two visible current facts and undoes with new identities while preserving the audit chain', async () => {
  const { store } = await fixture()
  const first = active(await store.remember(input('本周准备报告', { scope: { kind: 'session', sessionId: a.sessionId } }), a))
  const second = active(await store.remember(input('本周准备演示', { scope: { kind: 'session', sessionId: a.sessionId } }), a))
  const merged = active(await store.remember(input('本周准备报告与演示', { merge: [first.id, second.id], scope: first.scope }), a))
  expect(store.search('本周', undefined, 20, a).map(row => row.id)).toEqual([merged.id])
  const evolution = store.evolutions(a).find(row => row.kind === 'merge')!
  await store.undo(evolution.id, a)
  const restored = store.search('本周', undefined, 20, a)
  expect(restored.map(row => row.text).sort()).toEqual([first.text, second.text].sort())
  expect(restored.every(row => row.id !== first.id && row.id !== second.id)).toBe(true)
  expect(store.history(a).filter(row => row.id === first.id || row.id === second.id).every(row => row.status === 'superseded')).toBe(true)
  await expect(store.undo(evolution.id, a)).rejects.toThrow(/undo|撤销|变化/)
  await store.forget(restored[0]!.id)
  expect(store.search(restored[0]!.text, undefined, 20, a).some(row => row.id === first.id || row.id === second.id)).toBe(false)
})

it('settles expired facts as historical and allows an explicit undo to create a current correction', async () => {
  const { store } = await fixture(), now = Date.now()
  const old = active(await store.remember(input('今晚吃饭', { scope: { kind: 'session', sessionId: a.sessionId }, expiresAt: new Date(now + 1000).toISOString() }), a))
  vi.spyOn(Date, 'now').mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  expect(store.search('吃饭', undefined, 5, a)).toEqual([])
  expect(store.history(a).find(row => row.id === old.id)?.status).toBe('expired')
  const evolution = store.evolutions(a).find(row => row.kind === 'expire')!
  await store.undo(evolution.id, a)
  const restored = store.search('吃饭', undefined, 5, a)[0]!
  expect(restored.id).not.toBe(old.id)
  expect(restored.expiresAt).toBeUndefined()
})

it('updates model recall usage and ranking without updating statistics for read-only human browsing', async () => {
  const { store } = await fixture()
  const one = active(await store.remember(input('喜欢茶甲', { scope: { kind: 'global' } }), a))
  const two = active(await store.remember(input('喜欢茶乙', { scope: { kind: 'global' } }), a))
  const before = store.history(a)
  store.listApproved(a); store.history(a); store.evolutions(a)
  expect(store.history(a)).toEqual(before)
  await store.recall('茶甲', a)
  await store.recall('茶甲', a)
  expect(store.search('喜欢茶', undefined, 20, a)[0]?.id).toBe(one.id)
  expect(store.get(one.id)?.useCount).toBe(2)
  expect(store.search('茶乙', undefined, 5, a).map(row => row.id)).toEqual([two.id])
})

it('refuses secrets, invalid targets, scope elevation and cancelled writes without leaving an evolution', async () => {
  const { store, root } = await fixture()
  for (const text of ['我的口令是隔离合成示例', '口令：隔离合成示例', '我的 API key 是 sk-abcdefgh123456789012345678', '身份证号 110101199001010010', '银行卡号 6222021234567890123']) {
    await expect(store.remember(input(text), a)).rejects.toThrow(/敏感|密钥|证件|secret/)
    await expect(store.propose(input(text))).rejects.toThrow(/敏感|密钥|证件|secret/)
    await expect(store.appendRecent({ text, source: input(text).source, sharing: 'session' })).rejects.toThrow(/敏感|密钥|证件|secret/)
  }
  const local = active(await store.remember(input('项目资料', { scope: { kind: 'workspace', workspaceId: a.workspaceId! } }), a))
  await expect(store.correct(input('项目资料全局', { replaces: local.id, scope: { kind: 'global' } }), a)).rejects.toThrow(/确认|scope/)
  await expect(store.correct(input('替换别处资料', { replaces: local.id, scope: { kind: 'global' } }), c)).rejects.toThrow(/可见|visible/)
  const abort = new AbortController(); abort.abort(new Error('cancel'))
  await expect(store.correct(input('项目新资料', { replaces: local.id, scope: local.scope }), a, abort.signal)).rejects.toThrow(/cancel/)
  expect(store.evolutions(a)).toEqual([])
  expect((await MemoryStore.open(root)).get(local.id)?.text).toBe(local.text)
})

it('loads format-one records with explicit old defaults and rejects malformed added fields', async () => {
  const { store, root } = await fixture()
  const draft = await store.propose(input('旧记忆'))
  await store.completeReview(store.createReview(draft.id), { approve: [draft.id], reject: [] })
  const path = join(root, 'memories.json'), document = parseMemories(JSON.parse(await readFile(path, 'utf8')))
  const { records, evolutions: _evolutions, cautious: _cautious, ...file } = document
  const [record, ...remaining] = records
  if (record === undefined) throw new Error('missing fixture record')
  const { scope: _scope, lastUsedAt: _lastUsedAt, useCount: _useCount, ...legacy } = record
  const old = { ...file, records: [legacy, ...remaining] }
  await writeFile(path, JSON.stringify(old))
  const reopened = await MemoryStore.open(root)
  expect(reopened.get(draft.id)).toMatchObject({ scope: { kind: 'global' }, useCount: 0, lastUsedAt: legacy.createdAt })
  await writeFile(path, JSON.stringify({ ...old, records: [{ ...legacy, useCount: -1 }, ...remaining] }))
  await expect(MemoryStore.open(root)).rejects.toThrow(/count|统计|number/)
})

it('commits all cautious merge targets together and records one reversible merge', async () => {
  const { store } = await fixture()
  const one = active(await store.remember(input('本周报告'), a))
  const two = active(await store.remember(input('本周演示'), a))
  await store.setCautious(true)
  const result = await store.remember(input('本周报告与演示', { merge: [one.id, two.id], scope: one.scope }), a)
  const draft = result.draft!
  await store.completeReview(store.createReview(draft.id, a), { approve: [draft.id], reject: [] })
  expect(store.search('本周', undefined, 20, a).map(row => row.id)).toEqual([draft.id])
  expect(store.evolutions(a).filter(entry => entry.kind === 'merge')).toHaveLength(1)
})

it('restores the affected dependency chain using new ids when undoing expiry', async () => {
  const { store } = await fixture(), now = Date.now()
  const parent = active(await store.remember(input('临时事实', { expiresAt: new Date(now + 1000).toISOString() }), a))
  const child = active(await store.remember(input('派生说明', { scope: parent.scope, derivedFrom: [parent.id] }), a))
  vi.spyOn(Date, 'now').mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  await store.undo(store.evolutions(a).find(entry => entry.kind === 'expire')!.id, a)
  const restored = store.listApproved(a)
  expect(restored.map(row => row.text).sort()).toEqual([parent.text, child.text].sort())
  expect(restored.every(row => row.id !== parent.id && row.id !== child.id)).toBe(true)
  expect(restored.find(row => row.text === child.text)?.derivedFrom).toEqual([restored.find(row => row.text === parent.text)!.id])
})

it('keeps a global correction auditable and undoable without exposing another Session private dependent', async () => {
  const { store } = await fixture()
  const parent = active(await store.remember(input('我喜欢茶', { scope: { kind: 'global' } }), a))
  await store.remember(input('另一个会话的私有派生', { scope: { kind: 'session', sessionId: b.sessionId }, derivedFrom: [parent.id] }), b)
  await store.correct(input('我喜欢咖啡', { scope: parent.scope, replaces: parent.id }), a)
  const audit = store.evolutions(a)[0]!
  expect(audit).toBeDefined()
  expect(JSON.stringify(audit)).not.toContain('另一个会话的私有派生')
  const restored = await store.undo(audit.id, a)
  expect(restored.map(row => row.text)).toEqual([parent.text])
  expect(store.listApproved(b).some(row => row.text === '另一个会话的私有派生')).toBe(true)
})

it('validates recall before any expiry settlement or audit commit', async () => {
  const { store, root } = await fixture()
  await store.remember(input('今晚事件', { expiresAt: new Date(Date.now() - 1).toISOString() }), a)
  const before = await readFile(join(root, 'memories.json'), 'utf8')
  await expect(store.recall('事件', a, undefined, 0)).rejects.toThrow(/limit/)
  expect(await readFile(join(root, 'memories.json'), 'utf8')).toBe(before)
})

it('does not append an identical explicit correction or conflate C with C++', async () => {
  const { store } = await fixture()
  const old = active(await store.remember(input('我喜欢 C++'), a))
  const same = active(await store.correct(input(old.text, { scope: old.scope, replaces: old.id }), a))
  expect(same.id).toBe(old.id)
  await store.remember(input('我喜欢 C'), a)
  expect(store.listApproved(a)).toHaveLength(2)
})

it('recognizes opposite statements about the same preference as a replacement', async () => {
  const { store } = await fixture()
  await store.remember(input('我喜欢辣'), a)
  await store.remember(input('我不喜欢辣'), a)
  expect(store.listApproved(a).map(row => row.text)).toEqual(['我不喜欢辣'])
})

it('rechecks official membership at queued commit instead of retaining an earlier workspace grant', async () => {
  const { root } = await fixture()
  let current: MemoryView = a
  const store = await MemoryStore.open(root, {}, () => current)
  const pending = store.remember(input('项目范围事实', { scope: { kind: 'workspace', workspaceId: a.workspaceId! } }), a)
  current = { ...a, workspaceId: c.workspaceId! }
  await expect(pending).rejects.toThrow(/scope|可见|工作区/)
  expect(store.history(current)).toEqual([])
  expect(store.evolutions(current)).toEqual([])
})

it('does not retain a queued recent note whose referenced workspace fact became invisible', async () => {
  const { root } = await fixture()
  let current: MemoryView = a
  const store = await MemoryStore.open(root, {}, () => current)
  const fact = active(await store.remember(input('项目使用工具甲', { scope: { kind: 'workspace', workspaceId: a.workspaceId! } }), a))
  const pending = store.appendRecent({ text: '近期使用了工具甲', source: { ...fact.source, seqs: [2] }, sharing: 'shared', memoryIds: [fact.id] }, undefined, a)
  current = { ...a, workspaceId: c.workspaceId! }
  await expect(pending).rejects.toThrow(/可见|scope/)
})

it('preserves a dependent fact independent expiry when undoing its parent expiry', async () => {
  const { store } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const parent = active(await store.remember(input('临时父事实', { expiresAt: new Date(now + 1000).toISOString() }), a))
  const deadline = new Date(now + 60_000).toISOString()
  await store.remember(input('有独立期限的派生事实', { scope: parent.scope, derivedFrom: [parent.id], expiresAt: deadline }), a)
  clock.mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  await store.undo(store.evolutions(a).find(row => row.kind === 'expire')!.id, a)
  expect(store.search('独立期限', undefined, 5, a)[0]?.expiresAt).toBe(deadline)
  clock.mockReturnValue(now + 62_000)
  expect(store.search('独立期限', undefined, 5, a)).toEqual([])
})

it('deduplicates equivalent subjects without creating a replacement history', async () => {
  const { store } = await fixture()
  const old = active(await store.remember(input('用户喜欢茶'), a))
  const next = active(await store.remember(input('我喜欢茶'), a))
  expect(next.id).toBe(old.id)
  expect(store.history(a)).toHaveLength(1); expect(store.evolutions(a)).toEqual([])
})

it.each([false, true])('resolves a residence correction before cautious mode=%s is applied', async (cautious) => {
  const { store } = await fixture(), scope = { kind: 'session' as const, sessionId: a.sessionId }
  const old = active(await store.remember(input('我目前住在北京', { scope }), a))
  await store.setCautious(cautious)
  const next = await store.remember(input('我目前住在上海', { scope }), a)
  if (cautious) {
    expect(next.state).toBe('draft'); expect(next.draft?.replaces).toBe(old.id)
    await store.completeReview(store.createReview(next.draft!.id, a), { approve: [next.draft!.id], reject: [] })
  } else expect(next.state).toBe('active')
  expect(store.listApproved(a).map(row => row.text)).toEqual(['我目前住在上海'])
  expect(store.evolutions(a).filter(row => row.kind === 'replace')).toHaveLength(1)
})

it('merges a supported complete plan supplement without explicit merge ids', async () => {
  const { store } = await fixture(), scope = { kind: 'session' as const, sessionId: a.sessionId }
  await store.remember(input('本周准备报告', { scope }), a)
  await store.remember(input('本周准备演示', { scope }), a)
  await store.remember(input('本周准备报告与演示', { scope }), a)
  expect(store.listApproved(a).map(row => row.text)).toEqual(['本周准备报告与演示'])
  expect(store.evolutions(a).filter(row => row.kind === 'merge')).toHaveLength(1)
})

it('keeps source-confirmed writes in drafts when cautious mode is on', async () => {
  const { store } = await fixture()
  await store.setCautious(true)
  const result = await store.remember(input('用户喜欢茶'), a, undefined, { confirmed: true, approval: 'synthetic-human-question' })
  expect(result.state).toBe('draft')
  expect(store.listApproved(a)).toEqual([])
  await store.completeReview(store.createReview(result.draft!.id, a), { approve: [result.draft!.id], reject: [] })
  expect(store.listApproved(a)).toHaveLength(1); expect(store.approvals()).toHaveLength(1)
})

it('resolves optional drafts before the human review and rejects stale targets without changing the shown plan', async () => {
  const { store } = await fixture()
  const old = active(await store.remember(input('我喜欢辣'), a))
  const draft = await store.propose(input('我不喜欢辣', { scope: old.scope }), undefined, a)
  expect(draft.replaces).toBe(old.id)
  const review = store.createReview(draft.id, a)
  await store.correct(input('我不喜欢辣椒', { scope: old.scope, replaces: old.id }), a)
  await expect(store.completeReview(review, { approve: [draft.id], reject: [] })).rejects.toThrow(/active|失效|有效/)
  expect(store.listApproved(a).map(row => row.text)).toEqual(['我不喜欢辣椒'])
  expect(store.drafts().find(row => row.id === draft.id)?.replaces).toBe(old.id)
})

it('rejects a stale empty-target review instead of activating two names', async () => {
  const { store, root } = await fixture()
  await store.setCautious(true)
  const draft = (await store.remember(input('以后叫我小王'), a)).draft!
  const review = store.createReview(draft.id, a)
  await store.setCautious(false)
  await store.remember(input('以后叫我小李'), a)
  await expect(store.completeReview(review, { approve: [draft.id], reject: [] })).rejects.toThrow(/变化|冲突|草稿/)
  const reopened = await MemoryStore.open(root)
  expect(reopened.listApproved(a).map(row => row.text)).toEqual(['以后叫我小李'])
  expect(reopened.drafts().map(row => row.id)).toEqual([draft.id]); expect(reopened.approvals()).toEqual([])
})

it('still approves two independent cautious preferences together', async () => {
  const { store } = await fixture()
  await store.setCautious(true)
  const first = (await store.remember(input('我喜欢辣'), a)).draft!, second = (await store.remember(input('我喜欢绿茶'), a)).draft!
  await store.completeReview(store.createReview([first.id, second.id], a), { approve: [first.id, second.id], reject: [] })
  expect(store.listApproved(a).map(row => row.text).sort()).toEqual(['我喜欢绿茶', '我喜欢辣'].sort())
})

it('restores an expired nickname when no current name conflicts', async () => {
  const { store, root } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await store.remember(input('以后叫我小王', { scope: { kind: 'session', sessionId: a.sessionId }, expiresAt: new Date(now + 1000).toISOString() }), a)
  clock.mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  await store.undo(store.evolutions(a).find(row => row.kind === 'expire')!.id, a)
  expect((await MemoryStore.open(root)).listApproved(a).map(row => row.text)).toEqual(['以后叫我小王'])
})

it.each([['我喜欢辣', '我不喜欢辣'], ['同一条普通结论', '同一条普通结论']])('rejects conflicting empty-target drafts atomically: %s / %s', async (firstText, secondText) => {
  const { store, root } = await fixture()
  await store.setCautious(true)
  const first = (await store.remember(input(firstText), a)).draft!, second = (await store.remember(input(secondText), a)).draft!
  const ids = [first.id, second.id]
  await expect(store.completeReview(store.createReview(ids, a), { approve: ids, reject: [] })).rejects.toThrow(/变化|冲突|草稿/)
  const reopened = await MemoryStore.open(root)
  expect(reopened.listApproved(a)).toEqual([]); expect(reopened.drafts()).toHaveLength(2); expect(reopened.approvals()).toEqual([])
  await reopened.completeReview(reopened.createReview([first.id, second.id], a), { approve: [first.id], reject: [second.id] })
  expect(reopened.listApproved(a).map(row => row.text)).toEqual([firstText])
})

it('rejects expiry undo when a new root already occupies the same fact slot', async () => {
  const { store, root } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const scope = { kind: 'session' as const, sessionId: a.sessionId }
  await store.remember(input('以后叫我小王', { scope, expiresAt: new Date(now + 1000).toISOString() }), a)
  clock.mockReturnValue(now + 2000)
  await store.settleExpirations(a)
  const expiry = store.evolutions(a).find(row => row.kind === 'expire')!
  await store.remember(input('以后叫我小李', { scope }), a)
  const before = await readFile(join(root, 'memories.json'), 'utf8')
  await expect(store.undo(expiry.id, a)).rejects.toThrow(/变化|冲突|撤销/)
  expect(await readFile(join(root, 'memories.json'), 'utf8')).toBe(before)
  expect((await MemoryStore.open(root)).listApproved(a).map(row => row.text)).toEqual(['以后叫我小李'])
})

it('evaluates historical dependency expiry identically before either Session settles it', async () => {
  const { store, root } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const parent = active(await store.remember(input('临时来源', { scope: { kind: 'session', sessionId: a.sessionId }, expiresAt: new Date(now + 1000).toISOString() }), a))
  const child = active(await store.remember(input('结论初稿', { category: 'shared_experience', scope: { kind: 'global' }, derivedFrom: [parent.id] }), a, undefined, { confirmed: true }))
  const next = active(await store.correct(input('结论修订', { category: child.category, scope: child.scope, replaces: child.id, source: { ...child.source, seqs: [3] } }), a))
  await store.appendRecent({ text: next.text, source: next.source, sharing: 'shared', memoryIds: [next.id] })
  clock.mockReturnValue(now + 2000)
  const reopened = await MemoryStore.open(root)
  expect(await reopened.recall('结论', b)).toEqual([])
  expect(reopened.renderRecent(b.sessionId, new Set(), b)).toBe('')
  await reopened.settleExpirations(a)
  expect(await reopened.recall('结论', b)).toEqual([])
})

it('preserves external dependencies of an absorbed merge source and accepts internal dependencies', async () => {
  const { store } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const parent = active(await store.remember(input('临时依据', { scope: { kind: 'global' }, expiresAt: new Date(now + 1000).toISOString() }), a))
  const independent = active(await store.remember(input('独立要点', { scope: parent.scope }), a))
  const child = active(await store.remember(input('派生要点', { scope: parent.scope, derivedFrom: [parent.id] }), a))
  const merged = active(await store.remember(input('独立与派生合并', { scope: parent.scope, merge: [independent.id, child.id] }), a))
  expect(store.get(merged.id)?.text).toBe(merged.text)
  clock.mockReturnValue(now + 2000)
  expect(store.get(merged.id, b)).toBeUndefined()
})

it('does not require an absorbed parent to remain a separate active version', async () => {
  const { store } = await fixture()
  const parent = active(await store.remember(input('依据', { scope: { kind: 'global' } }), a))
  const child = active(await store.remember(input('派生', { scope: parent.scope, derivedFrom: [parent.id] }), a))
  const merged = active(await store.remember(input('依据与派生的完整合并', { scope: parent.scope, merge: [parent.id, child.id] }), a))
  expect(store.get(merged.id)?.text).toBe(merged.text)
})

it('keeps undo-restored independent branches free of the undone merge dependency', async () => {
  const { store } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const parent = active(await store.remember(input('临时依据', { scope: { kind: 'global' }, expiresAt: new Date(now + 1000).toISOString() }), a))
  const first = active(await store.remember(input('独立要点', { scope: parent.scope }), a))
  const second = active(await store.remember(input('派生要点', { scope: parent.scope, derivedFrom: [parent.id] }), a))
  await store.remember(input('合并内容', { scope: parent.scope, merge: [first.id, second.id] }), a)
  await store.undo(store.evolutions(a).find(row => row.kind === 'merge')!.id, a)
  clock.mockReturnValue(now + 2000)
  expect(store.listApproved(b).map(row => row.text)).toEqual(['独立要点'])
  await store.settleExpirations(a)
  expect(store.listApproved(b).map(row => row.text)).toEqual(['独立要点'])
})

it('does not retain a dependency introduced only by an undone correction', async () => {
  const { store } = await fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const parent = active(await store.remember(input('临时依据', { scope: { kind: 'global' }, expiresAt: new Date(now + 1000).toISOString() }), a))
  const old = active(await store.remember(input('独立要点', { scope: parent.scope }), a))
  await store.correct(input('暂时依赖依据的更正', { scope: old.scope, replaces: old.id, derivedFrom: [parent.id] }), a)
  await store.undo(store.evolutions(a).find(row => row.kind === 'replace')!.id, a)
  clock.mockReturnValue(now + 2000)
  expect(store.listApproved(b).map(row => row.text)).toEqual(['独立要点'])
  await store.settleExpirations(a)
  expect(store.listApproved(b).map(row => row.text)).toEqual(['独立要点'])
})
