import { existsSync, utimesSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { memoryId } from '../src/durable.ts'
import {
  closeAllRuntimeDbs,
  closeRuntimeDb,
  getRuntimeDbPoolStats,
  MAX_OPEN_RUNTIME_DB_HANDLES,
  MemoryRuntimeDb,
} from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'avenlo-perf-e1-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeActiveRecord(id: string, text: string, sessionId: SessionId): MemoryRecord {
  const memId = memoryId(id)
  return {
    id: memId,
    factId: memId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId, seqs: [1], detail: 'perf test record', nature: 'reported' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'test',
  }
}

afterEach(async () => {
  closeAllRuntimeDbs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir === undefined) continue
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-perf-e1-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Track E1: runtime-db persistent handle pool & prepared statement cache', () => {
  it('reuses a single pooled SQLite handle and caches prepared statements across sequential calls', async () => {
    const dir = await makeTempDir()
    const dbA = new MemoryRuntimeDb(dir)
    const dbB = new MemoryRuntimeDb(dir)
    const baseStats = getRuntimeDbPoolStats()

    expect(dbA.setMetaValue('perf_key', 'v1')).toBe(true)
    const afterFirstWrite = getRuntimeDbPoolStats()
    expect(afterFirstWrite.totalOpens - baseStats.totalOpens).toBe(1)
    expect(afterFirstWrite.openHandles).toBeGreaterThanOrEqual(1)
    expect(afterFirstWrite.cachedStatements).toBeGreaterThanOrEqual(1)

    // Repeat sequential read & write calls through both MemoryRuntimeDb instances sharing the canonical DB path
    const cardId = memoryId('stmt-reuse-card')
    for (let i = 0; i < 6; i += 1) {
      expect(dbA.getMetaValue('perf_key')).toBe('v1')
      expect(dbB.getMetaValue('perf_key')).toBe('v1')
      dbA.recordRetrievalStats([{ id: cardId, baseUseCount: i }], `2026-12-01T00:00:0${String(i)}.000Z`)
      const loaded = dbB.loadRetrievalStats([cardId])
      expect(loaded.get(cardId)?.count).toBe(i + 1)
    }

    const afterBurst = getRuntimeDbPoolStats()
    // Exactly 1 SQLite handle open for this DB path across all 25+ sequential operations!
    expect(afterBurst.totalOpens - baseStats.totalOpens).toBe(1)
    expect(afterBurst.handleHits - baseStats.handleHits).toBeGreaterThanOrEqual(24)
    expect(afterBurst.statementCacheHits - baseStats.statementCacheHits).toBeGreaterThanOrEqual(20)

    // Close via explicit closeRuntimeDb(path) and verify WAL PRAGMA persisted + Windows rm succeeds with zero EBUSY
    expect(closeRuntimeDb(dbA.getDbPath())).toBe(true)
    expect(closeRuntimeDb(dbA.getDbPath())).toBe(false)

    const inspectDb = new DatabaseSync(dbA.getDbPath(), { readOnly: true })
    try {
      const modeRow = inspectDb.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      expect(modeRow?.journal_mode?.toLowerCase()).toBe('wal')
    } finally {
      inspectDb.close()
    }

    const afterClose = getRuntimeDbPoolStats()
    expect(afterClose.openHandles).toBe(0)
    expect(afterClose.cachedStatements).toBe(0)
    expect(afterClose.explicitCloses - baseStats.explicitCloses).toBeGreaterThanOrEqual(1)

    await rm(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  })

  it('evicts handles via bounded LRU (maxOpenHandles = 8) and auto-closes idle handles cleanly on Windows', async () => {
    expect(MAX_OPEN_RUNTIME_DB_HANDLES).toBe(8)
    const dirs: string[] = []
    const baseStats = getRuntimeDbPoolStats()

    for (let i = 0; i < MAX_OPEN_RUNTIME_DB_HANDLES + 2; i += 1) {
      const dir = await makeTempDir()
      dirs.push(dir)
      const runtimeDb = new MemoryRuntimeDb(dir)
      expect(runtimeDb.setMetaValue('slot', String(i))).toBe(true)
    }

    const afterOverflow = getRuntimeDbPoolStats()
    expect(afterOverflow.openHandles).toBe(MAX_OPEN_RUNTIME_DB_HANDLES)
    expect(afterOverflow.lruEvictions - baseStats.lruEvictions).toBeGreaterThanOrEqual(2)

    // The 2 LRU-evicted directories must already have zero open Windows file locks and delete immediately!
    for (const evictedDir of dirs.slice(0, 2)) {
      await rm(evictedDir, { recursive: true, force: true })
      expect(existsSync(evictedDir)).toBe(false)
    }

    for (const dir of dirs.slice(2)) {
      expect(closeRuntimeDb(dir)).toBe(true)
    }
    expect(getRuntimeDbPoolStats().openHandles).toBe(0)

    // Verify unref()'d idle auto-close timer releases handles without explicit close()
    const idleDir = await makeTempDir()
    const beforeIdle = getRuntimeDbPoolStats()
    const shortIdleDb = new MemoryRuntimeDb(idleDir, { idleCloseMs: 40 })
    expect(shortIdleDb.setMetaValue('idle_probe', 'ok')).toBe(true)
    expect(getRuntimeDbPoolStats().openHandles).toBe(1)

    await new Promise(resolveTimer => setTimeout(resolveTimer, 140))

    const afterIdle = getRuntimeDbPoolStats()
    expect(afterIdle.openHandles).toBe(0)
    expect(afterIdle.idleEvictions - beforeIdle.idleEvictions).toBeGreaterThanOrEqual(1)

    // Immediate directory removal on Windows succeeds with zero EBUSY!
    await rm(idleDir, { recursive: true, force: true })
    expect(existsSync(idleDir)).toBe(false)
  })

  it('releases Windows SQLite file locks immediately on MemoryStore.close() and closeRuntimeDb()', async () => {
    const dirA = await makeTempDir()
    const storeA = await MemoryStore.open(dirA)
    const view: MemoryView = { sessionId: SessionId('perf-close-s1') }

    await storeA.remember({
      category: 'user_fact',
      text: '打包脚本默认开启 WAL 与预编译语句缓存',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, view)
    await storeA.recallDetailed('预编译语句缓存', view)
    await storeA.flushDirtyUsageStats()
    expect(getRuntimeDbPoolStats().openHandles).toBeGreaterThanOrEqual(1)

    storeA.close()
    await rm(dirA, { recursive: true, force: true })
    expect(existsSync(dirA)).toBe(false)

    // Direct closeRuntimeDb(directory) also releases the lock cleanly
    const dirB = await makeTempDir()
    const storeB = await MemoryStore.open(dirB)
    await storeB.remember({
      category: 'user_fact',
      text: '单元测试清理目录绝不能触发 Windows EBUSY',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'user', nature: 'reported' },
    }, view)
    expect(closeRuntimeDb(dirB)).toBe(true)
    await rm(dirB, { recursive: true, force: true })
    expect(existsSync(dirB)).toBe(false)
    storeB.close()
  })

  it('recovers cleanly from external DB removal/recreation and detects external file identity replacement', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    const dbPath = runtimeDb.getDbPath()
    const sid = SessionId('perf-recover-s1')

    runtimeDb.syncRecords([makeActiveRecord('rec-1', '初始 SQLite 派生记录', sid)], 1)
    expect(runtimeDb.needsRebuild()).toBe(false)
    expect(runtimeDb.setMetaValue('phase', 'initial')).toBe(true)
    expect(runtimeDb.getMetaValue('phase')).toBe('initial')

    // 1. Live identity mismatch while handle is open: externally shift mtime via utimesSync
    const statsBeforeIdentity = getRuntimeDbPoolStats()
    const futureTime = new Date(Date.now() + 60_000)
    utimesSync(dbPath, futureTime, futureTime)
    expect(runtimeDb.getMetaValue('phase')).toBe('initial')
    const statsAfterIdentity = getRuntimeDbPoolStats()
    expect(statsAfterIdentity.identityEvictions - statsBeforeIdentity.identityEvictions).toBe(1)
    expect(statsAfterIdentity.totalOpens - statsBeforeIdentity.totalOpens).toBe(1)

    // 2. External DB file deletion & full recreation recovery
    runtimeDb.close()
    await rm(dbPath, { force: true })
    await rm(`${dbPath}-wal`, { force: true })
    await rm(`${dbPath}-shm`, { force: true })

    expect(runtimeDb.needsRebuild()).toBe(true)
    expect(runtimeDb.getMetaValue('phase')).toBeUndefined()

    runtimeDb.syncRecords([makeActiveRecord('rec-2', '删库重建后的全新记录', sid)], 2)
    expect(runtimeDb.needsRebuild()).toBe(false)
    expect(runtimeDb.getMetaCommitSeq()).toBe(2)
    expect(runtimeDb.setMetaValue('phase', 'recreated')).toBe(true)
    expect(runtimeDb.getMetaValue('phase')).toBe('recreated')

    runtimeDb.close()
  })
})

describe('Track E1: selective BM25 cache preservation vs content/visibility invalidation', () => {
  it('preserves BM25 index cache across recordMatchedUsage, flushDirtyUsageStats, recallDetailed, feedback, and recent notes while invalidating immediately on body/remember/domain/alias/forget changes', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-perf-bm25')
    const view: MemoryView = { sessionId: SessionId('sess-perf-bm25'), workspaceId: wsId }

    const first = await store.remember({
      category: 'user_fact',
      text: '后端服务采用 TypeScript 严格校验与精确可选属性检查',
      domain: 'project',
      tags: ['typescript', 'strict'],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'project rule', nature: 'reported' },
    }, view)
    const second = await store.remember({
      category: 'user_fact',
      text: '数据库索引默认启用 SQLite WAL 日志并复用预编译语句',
      domain: 'project',
      tags: ['sqlite', 'wal'],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'db rule', nature: 'reported' },
    }, view)
    expect(first.record).toBeDefined()
    expect(second.record).toBeDefined()
    const id1 = first.record!.id
    const id2 = second.record!.id

    // Warm BM25 view cache
    const initialHits = store.search('TypeScript 严格校验', undefined, 5, view)
    expect(initialHits.map(r => r.id)).toEqual([id1])
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])
    const warmedStats = store.getBM25CacheStats()
    expect(warmedStats.builds).toBeGreaterThanOrEqual(1)

    // 1. recallDetailed (usage recording in SQLite) MUST preserve BM25 cache
    const recalled = await store.recallDetailed('SQLite WAL 预编译语句', view)
    expect(recalled.records.map(r => r.id)).toContain(id2)
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])

    // 2. recordMatchedUsage MUST preserve BM25 cache
    const matched = await store.recordMatchedUsage([id1], view)
    expect(matched[0]?.useCount).toBe(1)
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])

    // 3. recordRetrievalFeedback MUST preserve BM25 cache
    store.recordRetrievalFeedback({ kind: 'hit_helpful', recordIds: [id1] })
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])

    // 4. flushDirtyUsageStats writes memories.json and replaces in-memory doc ref,
    //    yet MUST preserve BM25 cache with ZERO rebuild on next search!
    const flushedCount = await store.flushDirtyUsageStats()
    expect(flushedCount).toBeGreaterThanOrEqual(1)
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])

    // 5. appendRecent, propose (draft-only), setCautious, and duplicate remember (usage-only)
    //    MUST preserve BM25 cache!
    await store.appendRecent({
      text: '刚刚完成了性能基准测试',
      source: { sessionId: view.sessionId, seqs: [3], detail: 'recent', nature: 'reported' },
      sharing: 'shared',
    })
    await store.propose({
      category: 'user_fact',
      text: '待审批草稿不应清空已生效条目的 BM25 缓存',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [4], detail: 'draft', nature: 'reported' },
    }, undefined, view)
    await store.setCautious(true)
    await store.setCautious(false)
    const dup = await store.remember({
      category: 'user_fact',
      text: '后端服务采用 TypeScript 严格校验与精确可选属性检查',
      domain: 'project',
      tags: ['typescript', 'strict'],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [5], detail: 'dup', nature: 'reported' },
    }, view)
    expect(dup.duplicate).toBe(true)

    // Subsequent searches & renderRelevantContext MUST hit the preserved BM25 cache with ZERO rebuilds!
    const postFlushHits = store.search('TypeScript 严格校验', undefined, 5, view)
    expect(postFlushHits.map(r => r.id)).toEqual([id1])
    expect(postFlushHits[0]?.useCount).toBe(2)

    const relevantXml = store.renderRelevantContext(view.sessionId, new Set(), '预编译语句 WAL', view, new Set(), 2048, 3)
    expect(relevantXml).toContain('SQLite WAL')

    const afterUsageCycle = store.getBM25CacheStats()
    expect(afterUsageCycle.builds).toBe(warmedStats.builds)
    expect(afterUsageCycle.invalidations).toBe(warmedStats.invalidations)
    expect(afterUsageCycle.hits).toBeGreaterThan(warmedStats.hits)

    // Ranking equivalence check against a freshly opened store
    const freshStore = await MemoryStore.open(dir)
    const freshHits = freshStore.search('TypeScript 严格校验', undefined, 5, view)
    expect(postFlushHits.map(r => r.id)).toEqual(freshHits.map(r => r.id))
    freshStore.close()

    // --- Now verify IMMEDIATE invalidation on every content / visibility / membership change ---

    // A. Remember a new record -> immediate invalidation
    const third = await store.remember({
      category: 'user_fact',
      text: '前端构建链使用 Vite 并检查相对路由规范',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [6], detail: 'new', nature: 'reported' },
    }, view)
    const id3 = third.record!.id
    expect(store.bm25CacheKeys()).toEqual([])
    expect(store.search('Vite 相对路由', undefined, 5, view).map(r => r.id)).toEqual([id3])
    expect(store.bm25CacheKeys()).toEqual([`${view.sessionId}|${wsId}|*`])

    // B. Edit record body -> immediate invalidation (moveOrPromote creates a new version ID preserving factId)
    const edited = await store.moveOrPromote(id3, { text: '前端构建链升级为 Rolldown 零外部依赖方案' }, view)
    expect(edited.factId).toBe(third.record!.factId)
    expect(store.bm25CacheKeys()).toEqual([])
    expect(store.search('Rolldown 零外部依赖', undefined, 5, view).map(r => r.id)).toEqual([edited.id])
    expect(store.search('Vite 相对路由', undefined, 5, view)).toEqual([])

    // C. Edit domain -> immediate invalidation
    const domainMoved = await store.moveOrPromote(edited.id, { domain: 'daily' }, view)
    expect(store.bm25CacheKeys()).toEqual([])
    store.search('Rolldown', undefined, 5, view)
    expect(store.bm25CacheKeys()).toHaveLength(1)

    // D. Update model-index aliases -> immediate invalidation and alias becomes searchable
    store.applyModelIndexEntries([{
      id: domainMoved.id,
      revisionHash: 'rev-alias-1',
      domain: 'project',
      kind: 'decision',
      summary: 'Rolldown bundler',
      aliases: ['hyperbundler'],
      tags: ['build'],
      enrichedBy: 'heuristic',
      updatedAt: '2026-12-01T01:00:00.000Z',
    }])
    expect(store.bm25CacheKeys()).toEqual([])
    expect(store.search('hyperbundler', undefined, 5, view).map(r => r.id)).toEqual([domainMoved.id])

    // E. Forget record -> immediate invalidation and forgotten record disappears
    await store.forget(domainMoved.id, undefined, undefined, view)
    expect(store.bm25CacheKeys()).toEqual([])
    expect(store.search('Rolldown', undefined, 5, view)).toEqual([])
    expect(store.search('hyperbundler', undefined, 5, view)).toEqual([])

    store.close()
  })

  it('preserves BM25 cache during legacy format-1 recordMatchedUsage upgrade when only usage changes', async () => {
    const dir = await makeTempDir()
    const sid = SessionId('legacy-bm25-s1')
    const view: MemoryView = { sessionId: sid }
    const rec = makeActiveRecord('legacy-bm25-1', '偏好使用黑咖啡搭配手冲滤杯', sid)
    await writeFile(
      join(dir, 'memories.json'),
      `${JSON.stringify({ format: 1, drafts: [], records: [rec], approvals: [], evolutions: [], cautious: false }, null, 2)}\n`,
      'utf8',
    )

    const store = await MemoryStore.open(dir)
    expect(store.search('黑咖啡 手冲滤杯', undefined, 5, view).map(r => r.id)).toEqual([rec.id])
    const beforeStats = store.getBM25CacheStats()
    expect(store.bm25CacheKeys()).toEqual([`${sid}||*`])

    const updated = await store.recordMatchedUsage([rec.id], view)
    expect(updated[0]?.useCount).toBe(1)
    expect(JSON.parse(await readFile(join(dir, 'memories.json'), 'utf8'))).toHaveProperty('format', 2)

    // BM25 cache MUST still be intact with zero rebuilds!
    expect(store.bm25CacheKeys()).toEqual([`${sid}||*`])
    expect(store.search('黑咖啡 手冲滤杯', undefined, 5, view).map(r => r.id)).toEqual([rec.id])
    const afterStats = store.getBM25CacheStats()
    expect(afterStats.builds).toBe(beforeStats.builds)
    expect(afterStats.invalidations).toBe(beforeStats.invalidations)
    expect(afterStats.hits).toBeGreaterThan(beforeStats.hits)

    store.close()
  })
})
