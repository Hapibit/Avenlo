import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { memoryId, parseMemories } from '../src/durable.ts'

const backupGate = vi.hoisted(() => ({
  armed: false,
  entered: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, async copyFile(...args: Parameters<typeof actual.copyFile>) {
    await actual.copyFile(...args)
    if (backupGate.armed && String(args[1]).endsWith('memories.format1.backup.json')) { backupGate.entered?.(); await backupGate.wait }
  } }
})
const source = { sessionId: SessionId('legacy-session'), seqs: [1], detail: '合成的历史来源', nature: 'reported' as const }
const rowId = memoryId('legacy-fact')
async function fixture(hasRecord = false) {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-upgrade-commit-'))
  const at = '2026-01-01T00:00:00.000Z'
  const record = { id: rowId, factId: rowId, category: 'user_fact', text: '用户喜欢绿茶', source, scope: { kind: 'global' }, createdAt: at,
    lastUsedAt: at, useCount: 0, status: 'active', approvedBy: 'synthetic-test' }
  const original = JSON.stringify({ format: 1, drafts: [], records: hasRecord ? [record] : [], approvals: [], evolutions: [], cautious: false }) + '\n'
  await writeFile(join(directory, 'memories.json'), original)
  const store = await MemoryStore.open(directory)
  return { directory, store, original }
}
async function cleanup(directory: string) {
  closeRuntimeDb(directory)
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-upgrade-commit-')) throw new Error('unexpected cleanup path')
  await rm(directory, { recursive: true, force: true })
}
it('keeps a format1 recall miss byte-identical without creating an upgrade backup', async () => {
  const { directory, store, original } = await fixture()
  try {
    expect(await store.recall('不会命中的查询', { sessionId: source.sessionId })).toEqual([])
    expect(await readFile(join(directory, 'memories.json'), 'utf8')).toBe(original)
    await expect(readFile(join(directory, 'memories.format1.backup.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await cleanup(directory) }
})
it('still persists actual recall usage and upgrades only when a fact is matched', async () => {
  const { directory, store, original } = await fixture(true)
  try {
    const results = await store.recall('绿茶', { sessionId: source.sessionId })
    expect(results[0]!.useCount).toBe(1)
    const reopened = await MemoryStore.open(directory)
    expect(reopened.get(rowId)?.useCount).toBe(1)
    expect(JSON.parse(await readFile(join(directory, 'memories.json'), 'utf8'))).toHaveProperty('format', 2)
    expect(await readFile(join(directory, 'memories.format1.backup.json'), 'utf8')).toBe(original)
  } finally { await cleanup(directory) }
})
it.each(['mutate', 'forget', 'owner-forget'] as const)('does not commit main or recent changes when cancellation arrives during backup I/O (%s)', async (kind) => {
  const { directory, store, original } = await fixture(true)
  const recent = JSON.stringify({ format: 1, notes: [] }) + '\n'
  await writeFile(join(directory, 'recent.json'), recent)
  let release = () => {}, operation: Promise<unknown> = Promise.resolve()
  try {
    const entered = new Promise<void>((resolve) => { backupGate.entered = resolve })
    backupGate.wait = new Promise<void>((resolve) => { release = resolve }); backupGate.armed = true
    const control = new AbortController()
    if (kind === 'mutate') operation = store.setCautious(true, control.signal)
    else if (kind === 'forget') operation = store.forget([rowId], control.signal)
    else {
      const plan = store.prepareOwner({ kind: 'forget', ids: [rowId] }, control.signal)
      operation = store.commitOwner(plan.id, control.signal)
    }
    await entered
    control.abort(new Error('cancelled during legacy backup'))
    const rejected = expect(operation).rejects.toThrow('cancelled during legacy backup')
    release(); await rejected
    expect(await readFile(join(directory, 'memories.json'), 'utf8')).toBe(original)
    expect(await readFile(join(directory, 'recent.json'), 'utf8')).toBe(recent)
    expect(store.get(rowId)?.status).toBe('active')
    expect(store.cautious()).toBe(false)
    expect(await readFile(join(directory, 'memories.format1.backup.json'), 'utf8')).toBe(original)
  } finally {
    backupGate.armed = false; release(); await operation.catch(() => {})
    await cleanup(directory)
  }
})
it('rechecks preview membership after backup I/O before starting the first business write', async () => {
  const { directory, original } = await fixture(true)
  let release = () => {}, operation: Promise<unknown> = Promise.resolve()
  try {
    const document = parseMemories(JSON.parse(original))
    const [template] = document.records
    if (template === undefined) throw new Error('missing fixture record')
    const sessionId = SessionId('closed-membership-during-backup')
    const sessionFact = memoryId('membership-session-fact')
    const workspaceFact = memoryId('membership-workspace-fact')
    document.records = [
      { ...template, id: workspaceFact, factId: workspaceFact, text: '叫我工作区甲', scope: { kind: 'workspace', workspaceId: WorkspaceId('membership-workspace') } },
      { ...template, id: sessionFact, factId: sessionFact, text: '叫我会话乙', scope: { kind: 'session', sessionId } },
    ]
    const before = JSON.stringify(document) + '\n'
    await writeFile(join(directory, 'memories.json'), before)
    const store = await MemoryStore.open(directory)
    let member = false
    // Host supplies the official membership query; this gate controls its value during backup I/O.
    const plan = store.prepareOwner({ kind: 'correct', id: sessionFact, text: '叫我会话丙' }, new AbortController().signal, () => member)
    const entered = new Promise<void>((resolve) => { backupGate.entered = resolve })
    backupGate.wait = new Promise<void>((resolve) => { release = resolve }); backupGate.armed = true
    operation = store.commitOwner(plan.id, new AbortController().signal)
    await entered
    member = true
    const rejected = expect(operation).rejects.toThrow(/成员关系已变化/)
    release(); await rejected
    expect(await readFile(join(directory, 'memories.json'), 'utf8')).toBe(before)
    expect(store.get(sessionFact)?.text).toBe('叫我会话乙')
  } finally {
    backupGate.armed = false; release(); await operation.catch(() => {})
    await cleanup(directory)
  }
})
