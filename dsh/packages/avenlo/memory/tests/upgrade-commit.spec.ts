import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { readCoreMemoryWatermarks } from '../src/core-memory-dao.ts'
import { memoryId } from '../src/durable.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { readCoreMemoryDoc, seedCoreMemoryDoc } from './core-sqlite-test-helpers.ts'

const source = { sessionId: SessionId('legacy-session'), seqs: [1], detail: '合成的历史来源', nature: 'reported' as const }
const rowId = memoryId('legacy-fact')

async function fixture(hasRecord = false) {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-upgrade-commit-'))
  const at = '2026-01-01T00:00:00.000Z'
  const record = {
    id: rowId,
    factId: rowId,
    category: 'user_fact' as const,
    text: '用户喜欢绿茶',
    source,
    scope: { kind: 'global' as const },
    createdAt: at,
    lastUsedAt: at,
    useCount: 0,
    status: 'active' as const,
    approvedBy: 'synthetic-test',
  }
  seedCoreMemoryDoc(directory, {
    format: 2,
    drafts: [],
    records: hasRecord ? [record] : [],
    approvals: [],
    evolutions: [],
    cautious: false,
  })
  const store = await MemoryStore.open(directory)
  return { directory, store }
}

async function cleanup(directory: string) {
  closeRuntimeDb(directory)
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-upgrade-commit-')) throw new Error('unexpected cleanup path')
  await rm(directory, { recursive: true, force: true })
}

it('keeps a recall miss write-free without creating legacy JSON or backup files', async () => {
  const { directory, store } = await fixture()
  try {
    const revBefore = readCoreMemoryWatermarks(openCoreDb(directory)).docRev
    expect(await store.recall('不会命中的查询', { sessionId: source.sessionId })).toEqual([])
    expect(readCoreMemoryWatermarks(openCoreDb(directory)).docRev).toBe(revBefore)
    expect(existsSync(join(directory, 'memories.json'))).toBe(false)
    expect(existsSync(join(directory, 'memories.format1.backup.json'))).toBe(false)
    expect(existsSync(resolveCoreDbPath(directory))).toBe(true)
  } finally {
    store.close()
    await cleanup(directory)
  }
})

it('persists actual recall usage into avenlo-core.sqlite when a fact is matched', async () => {
  const { directory, store } = await fixture(true)
  try {
    const results = await store.recall('绿茶', { sessionId: source.sessionId })
    expect(results[0]!.useCount).toBe(1)
    await store.flushDirtyUsageStats()
    const reopened = await MemoryStore.open(directory)
    try {
      expect(reopened.get(rowId)?.useCount).toBe(1)
      expect(readCoreMemoryDoc(directory).memories).toHaveProperty('format', 2)
      expect(existsSync(join(directory, 'memories.format1.backup.json'))).toBe(false)
    } finally {
      reopened.close()
    }
  } finally {
    store.close()
    await cleanup(directory)
  }
})

it.each(['mutate', 'forget', 'owner-forget'] as const)('does not commit main or recent changes when cancellation arrives before commit (%s)', async (kind) => {
  const { directory, store } = await fixture(true)
  try {
    const beforeMem = readCoreMemoryDoc(directory).memories
    const beforeRecent = readCoreMemoryDoc(directory).recent
    const control = new AbortController()
    let operation: Promise<unknown>
    if (kind === 'mutate') {
      control.abort(new Error('cancelled before tx'))
      operation = store.setCautious(true, control.signal)
    } else if (kind === 'forget') {
      control.abort(new Error('cancelled before tx'))
      operation = store.forget([rowId], control.signal)
    } else {
      const plan = store.prepareOwner({ kind: 'forget', ids: [rowId] }, new AbortController().signal)
      control.abort(new Error('cancelled before tx'))
      operation = store.commitOwner(plan.id, control.signal)
    }
    await expect(operation).rejects.toThrow('cancelled before tx')
    expect(readCoreMemoryDoc(directory).memories).toEqual(beforeMem)
    expect(readCoreMemoryDoc(directory).recent).toEqual(beforeRecent)
    expect(store.get(rowId)?.status).toBe('active')
    expect(store.cautious()).toBe(false)
  } finally {
    store.close()
    await cleanup(directory)
  }
})

it('rechecks preview membership before starting the first business write', async () => {
  const { directory, store: initialStore } = await fixture(true)
  initialStore.close()
  try {
    const existing = readCoreMemoryDoc(directory).memories
    const [template] = existing.records
    if (template === undefined) throw new Error('missing fixture record')
    const sessionId = SessionId('closed-membership-during-backup')
    const sessionFact = memoryId('membership-session-fact')
    const workspaceFact = memoryId('membership-workspace-fact')
    seedCoreMemoryDoc(directory, {
      ...existing,
      records: [
        { ...template, id: workspaceFact, factId: workspaceFact, text: '叫我工作区甲', scope: { kind: 'workspace', workspaceId: WorkspaceId('membership-workspace') } },
        { ...template, id: sessionFact, factId: sessionFact, text: '叫我会话乙', scope: { kind: 'session', sessionId } },
      ],
    })
    const before = readCoreMemoryDoc(directory).memories
    const store = await MemoryStore.open(directory)
    try {
      let member = false
      const plan = store.prepareOwner({ kind: 'correct', id: sessionFact, text: '叫我会话丙' }, new AbortController().signal, () => member)
      member = true
      await expect(store.commitOwner(plan.id, new AbortController().signal)).rejects.toThrow(/成员关系已变化/)
      expect(readCoreMemoryDoc(directory).memories).toEqual(before)
      expect(store.get(sessionFact)?.text).toBe('叫我会话乙')
    } finally {
      store.close()
    }
  } finally {
    await cleanup(directory)
  }
})
