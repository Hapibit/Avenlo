import { existsSync, utimesSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

    // 2. External DB file deletion & full recreation recovery (evict pooled handle without closing MemoryRuntimeDb instance)
    closeRuntimeDb(dbPath)
    await rm(dbPath, { force: true })
    await rm(`${dbPath}-wal`, { force: true })
    await rm(`${dbPath}-shm`, { force: true })

    expect(runtimeDb.needsRebuild()).toBe(true)
    expect(runtimeDb.getMetaValue('phase')).toBeUndefined()

    expect(runtimeDb.syncRecords([makeActiveRecord('rec-2', '删库重建后的全新记录', sid)], 2)).toBe(true)
    expect(runtimeDb.needsRebuild(2)).toBe(false)
    expect(runtimeDb.needsRebuild(3)).toBe(true)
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

  it('invalidates bm25Cache across bi-temporal validFrom/validTo swap at constant effective.length and on zero-write early returns', async () => {
    // 1. Bi-temporal handoff: Record A expires at T (validTo=T) while Record B activates at T (validFrom=T),
    // keeping effective.length === 1 across the boundary.
    const btDir = await makeTempDir()
    const sid = SessionId('bt-cache-s1')
    const view: MemoryView = { sessionId: sid }
    const t0 = Date.parse('2026-12-10T10:00:00.000Z')
    const tBoundary = Date.parse('2026-12-10T10:05:00.000Z')
    const isoBoundary = new Date(tBoundary).toISOString()
    const recA: MemoryRecord = {
      ...makeActiveRecord('bt-a', 'alpha_bitemporal 阶段方案甲', sid),
      validTo: isoBoundary,
    }
    const recB: MemoryRecord = {
      ...makeActiveRecord('bt-b', 'alpha_bitemporal 阶段方案乙', sid),
      validFrom: isoBoundary,
    }
    await writeFile(
      join(btDir, 'memories.json'),
      `${JSON.stringify({ format: 2, drafts: [], records: [recA, recB], approvals: [], evolutions: [], cautious: false }, null, 2)}\n`,
      'utf8',
    )

    vi.useFakeTimers()
    try {
      vi.setSystemTime(t0)
      const btStore = await MemoryStore.open(btDir)
      try {
        expect(btStore.search('alpha_bitemporal', undefined, 5, view).map(r => r.id)).toEqual([recA.id])
        // Advance to exact boundary T: effective.length stays 1, but cache MUST invalidate and return recB.
        vi.setSystemTime(tBoundary)
        expect(btStore.search('alpha_bitemporal', undefined, 5, view).map(r => r.id)).toEqual([recB.id])
      } finally {
        btStore.close()
      }
    } finally {
      vi.useRealTimers()
    }

    // 2. settleExpirations zero-write early return (settled.size === 0 after another instance wrote disk)
    // MUST bump generations/invalidate bm25Cache when memories or preferences changed.
    const settleDir = await makeTempDir()
    const expTime = new Date(Date.now() + 30).toISOString()
    const expRec = { ...makeActiveRecord('settle-exp', '过期临时条目', sid), expiresAt: expTime }
    const keepRec = makeActiveRecord('settle-keep', '星云观测台甲', sid)
    await writeFile(
      join(settleDir, 'memories.json'),
      `${JSON.stringify({ format: 2, drafts: [], records: [expRec, keepRec], approvals: [], evolutions: [], cautious: false }, null, 2)}\n`,
      'utf8',
    )
    const storeA = await MemoryStore.open(settleDir)
    const storeB = await MemoryStore.open(settleDir)
    try {
      expect(storeA.search('星云观测台甲', undefined, 5, view).map(r => r.id)).toEqual([keepRec.id])
      await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
      // storeB settles the expiration and updates the active record text while keeping activeCount identical.
      await storeB.settleExpirations(view)
      await storeB.correct({
        replaces: keepRec.id,
        category: 'user_fact',
        text: '珊瑚礁生态乙',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [2], detail: 'external-update', nature: 'reported' },
      }, view)
      // storeA enters settleExpirations (sees hasExpiredActiveRecord in its stale in-memory snapshot),
      // hits settled.size === 0 early return on disk, and MUST invalidate bm25Cache!
      await storeA.settleExpirations(view)
      expect(storeA.search('星云观测台甲', undefined, 5, view)).toEqual([])
      expect(storeA.search('珊瑚礁生态乙', undefined, 5, view).map(r => r.text)).toEqual(['珊瑚礁生态乙'])
    } finally {
      storeA.close()
      storeB.close()
    }

    // 3. commitLegacyUsageWrite zero-write early return (settled.size === 0 && matched.length === 0)
    // MUST invalidate bm25Cache when disk preferences OR records changed.
    const legacyDir = await makeTempDir()
    const legacyOld = makeActiveRecord('leg-old', '量子纠缠态甲', sid)
    const legacyTie = makeActiveRecord('leg-tie', '量子纠缠态甲', sid)
    const legacyNew = makeActiveRecord('leg-new', '深海火山口乙', sid)
    await writeFile(
      join(legacyDir, 'memories.json'),
      `${JSON.stringify({ format: 1, drafts: [], records: [legacyOld, legacyTie], approvals: [], evolutions: [], cautious: false }, null, 2)}\n`,
      'utf8',
    )
    const legStore = await MemoryStore.open(legacyDir)
    try {
      expect(legStore.search('量子纠缠态甲', undefined, 5, view).map(r => r.id)).toEqual([legacyOld.id, legacyTie.id])
      // 3a. Only preferences file changes on disk (memories.json unchanged): early return MUST bump prefsGeneration/clear bm25Cache.
      await writeFile(
        join(legacyDir, 'memory-preferences.json'),
        `${JSON.stringify({ version: 1, items: [{ factId: legacyTie.factId, pinned: true, importance: 90, updatedAt: new Date().toISOString() }] }, null, 2)}\n`,
        'utf8',
      )
      expect(await legStore.recordMatchedUsage([memoryId('nonexistent-legacy-id')], view)).toEqual([])
      expect(legStore.search('量子纠缠态甲', undefined, 5, view).map(r => r.id)).toEqual([legacyTie.id, legacyOld.id])

      // 3b. External writer replaces format-1 records on disk (activeCount stays 2 -> 1).
      await writeFile(
        join(legacyDir, 'memories.json'),
        `${JSON.stringify({ format: 1, drafts: [], records: [legacyNew], approvals: [], evolutions: [], cautious: false }, null, 2)}\n`,
        'utf8',
      )
      expect(await legStore.recordMatchedUsage([memoryId('nonexistent-legacy-id')], view)).toEqual([])
      expect(legStore.search('量子纠缠态甲', undefined, 5, view)).toEqual([])
      expect(legStore.search('深海火山口乙', undefined, 5, view).map(r => r.id)).toEqual([legacyNew.id])
    } finally {
      legStore.close()
    }
  })
})

describe('Architecture upgrades: O(1) index, reduced write clones, incremental graphCache, and BM25 hit reuse', () => {
  it('uses O(1) idMap/prefByFactId lookups and skips deep-cloning historical evolutions on writes', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('arch-o1-sess') }

    let current = (await store.remember({
      category: 'user_fact',
      text: '偏好配置版本 0',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
    }, view)).record!
    for (let i = 1; i <= 5; i += 1) {
      current = (await store.correct({
        replaces: current.id,
        category: 'user_fact',
        text: `偏好配置版本 ${String(i)}`,
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [i + 1], detail: 'correct', nature: 'reported' },
      }, view)).record!
    }
    await store.setOwnerPreference(current.id, { pinned: true }, null, new AbortController().signal, view)
    expect(store.isPinned(current.id)).toBe(true)

    const findSpy = vi.spyOn(Array.prototype, 'find')
    try {
      expect(store.isPinned(current.id)).toBe(true)
      store.recordRetrievalFeedback({ kind: 'hit_helpful', recordIds: [current.id] })
      expect(findSpy).not.toHaveBeenCalled()
    } finally {
      findSpy.mockRestore()
    }

    // Defensive immutability on returned copies
    const copy = store.get(current.id, view)!
    copy.text = 'mutated-externally'
    expect(store.get(current.id, view)?.text).toBe('偏好配置版本 5')

    // Propose & remember should NOT structuredClone the entire MemoryDocument with evolutions[]
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
    try {
      await store.propose({
        category: 'user_fact',
        text: '待审批新草稿不克隆历史演化',
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [10], detail: 'draft', nature: 'reported' },
      }, undefined, view)
      const clonedDocs = cloneSpy.mock.calls.filter(([arg]) =>
        typeof arg === 'object' && arg !== null && 'records' in arg && 'evolutions' in arg && 'approvals' in arg,
      )
      expect(clonedDocs).toHaveLength(0)

      await store.remember({
        category: 'user_fact',
        text: '独立新事实写入不克隆整包 evolutions',
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [11], detail: 'new', nature: 'reported' },
      }, view)
      const clonedFullDocsAfterWrite = cloneSpy.mock.calls.filter(([arg]) =>
        typeof arg === 'object' && arg !== null && 'records' in arg && 'evolutions' in arg && 'approvals' in arg,
      )
      expect(clonedFullDocsAfterWrite).toHaveLength(0)
    } finally {
      cloneSpy.mockRestore()
    }

    store.close()
  })

  it('maintains graphCache incrementally across syncRecords, applyModelIndexEntries, and purgeCards with zero full-table rescans', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('arch-graph-cache') }
    const rA = (await store.remember({
      category: 'user_fact',
      text: '算法模块 src/core/solver.ts 使用单调栈优化复杂度',
      topic: 'solver-core',
      globs: ['src/core/solver.ts'],
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'seed-a', nature: 'reported' },
    }, view)).record!
    const rB = (await store.remember({
      category: 'user_fact',
      text: '单元测试覆盖 src/core/solver.ts 全部边界',
      topic: 'solver-tests',
      globs: ['src/core/solver.ts'],
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'seed-b', nature: 'reported' },
    }, view)).record!

    const db = store.getRuntimeDb()
    const visible = new Set<string>([rA.id, rB.id])
    const warmScores = db.expandWithBipartitePPR(new Map([[rA.id, 1.0]]), visible)
    expect(warmScores.get(rB.id)).toBeGreaterThan(0)

    const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare')
    try {
      // Adding rC via remember() -> syncRecords() updates graphCache incrementally without rescanning card_entity_edges
      const rC = (await store.remember({
        category: 'user_fact',
        text: '性能压测确认 src/core/solver.ts 零回溯退化',
        topic: 'solver-perf',
        globs: ['src/core/solver.ts'],
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [3], detail: 'seed-c', nature: 'reported' },
      }, view)).record!

      // Adding an unrelated card rD linked only via LLM model-index alias also stays incremental
      const rD = (await store.remember({
        category: 'user_fact',
        text: '独立注意事项：注意栈溢出检查',
        topic: 'stack-guard',
        scope: { kind: 'global' },
        source: { sessionId: view.sessionId, seqs: [4], detail: 'seed-d', nature: 'reported' },
      }, view)).record!
      store.applyModelIndexEntries([
        {
          id: rA.id,
          revisionHash: 'rev-a-alias',
          domain: 'project',
          kind: 'convention',
          summary: 'solver',
          aliases: ['shared-alias-bridge'],
          tags: [],
          enrichedBy: 'llm',
          updatedAt: '2026-12-12T00:00:00.000Z',
        },
        {
          id: rD.id,
          revisionHash: 'rev-d-alias',
          domain: 'project',
          kind: 'convention',
          summary: 'guard',
          aliases: ['shared-alias-bridge'],
          tags: [],
          enrichedBy: 'llm',
          updatedAt: '2026-12-12T00:00:00.000Z',
        },
      ])

      const nextVisible = new Set<string>([rA.id, rB.id, rC.id, rD.id])
      const afterSyncScores = db.expandWithBipartitePPR(new Map([[rA.id, 1.0]]), nextVisible)
      expect(afterSyncScores.get(rC.id)).toBeGreaterThan(0)
      expect(afterSyncScores.get(rD.id)).toBeGreaterThan(0)

      // Purging rB removes its incident edges incrementally from graphCache
      await store.forget(rB.id, undefined, undefined, view)
      const afterForgetScores = db.expandWithBipartitePPR(new Map([[rA.id, 1.0]]), nextVisible)
      expect(afterForgetScores.has(rB.id)).toBe(false)
      expect(afterForgetScores.get(rC.id)).toBeGreaterThan(0)

      const edgeFullScans = prepareSpy.mock.calls.filter(([sql]) =>
        typeof sql === 'string' && sql.includes('SELECT card_id, eid FROM card_entity_edges'),
      )
      expect(edgeFullScans).toHaveLength(0)
    } finally {
      prepareSpy.mockRestore()
    }
    store.close()
  })

  it('reuses computed BM25 scored hits across hybrid-to-lexical fallback without double BM25 scoring', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(
      dir,
      {},
      undefined,
      undefined,
      undefined,
      () => ({
        mode: 'local',
        fingerprint: 'failing-local-embed',
        embedBatch: async () => {
          throw new Error('offline embedding')
        },
      }),
    )
    const view: MemoryView = { sessionId: SessionId('bm25-reuse-sess') }
    const saved = (await store.remember({
      category: 'user_fact',
      text: '项目规范：SQLite 索引重建必须保持增量缓存避免全表扫描',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'rule', nature: 'reported' },
    }, view)).record!
    await store.remember({
      category: 'user_fact',
      text: '日常记录：今天天气晴朗适合去公园散步',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'daily', nature: 'reported' },
    }, view)

    const beforeReuse = store.getBM25QueryReuseStats()
    const recalled = await store.renderRecalledContextAsyncDetailed(
      view.sessionId,
      new Set(),
      'SQLite 索引增量缓存全表扫描',
      view,
      2048,
      3,
      undefined,
      undefined,
      undefined,
      new Set(),
    )
    const afterReuse = store.getBM25QueryReuseStats()

    expect(recalled.ids).toEqual([saved.id])
    expect(recalled.text).toContain('增量缓存')
    expect(afterReuse.hits - beforeReuse.hits).toBeGreaterThanOrEqual(1)
    expect(afterReuse.rawExecutions - beforeReuse.rawExecutions).toBeLessThanOrEqual(2)
    store.close()
  })

  it('refuses RuntimeDb reopen after store.close() and deletes temp dir on Windows with zero EBUSY', async () => {
    closeAllRuntimeDbs()
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('close-guard-sess') }
    const saved = (await store.remember({
      category: 'user_fact',
      text: '关闭保护测试：store.close 后禁止重新打开 SQLite 连接池句柄',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'guard', nature: 'reported' },
    }, view)).record!
    const db = store.getRuntimeDb()
    const lease = db.acquireConsolidationLease('session:close-guard', 'owner-1', 60_000)
    expect(lease).toBeDefined()
    if (lease === undefined) throw new Error('expected active consolidation lease')
    expect(db.isClosed()).toBe(false)

    await store.idle()
    store.close()
    expect(db.isClosed()).toBe(true)

    const statsAfterClose = getRuntimeDbPoolStats()
    expect(statsAfterClose.openHandles).toBe(0)
    const opensBeforeClosedCalls = statsAfterClose.totalOpens

    expect(() => { db.releaseConsolidationLease(lease) }).not.toThrow()
    expect(db.isConsolidationLeaseValid(lease)).toBe(false)
    expect(db.acquireConsolidationLease('session:close-guard-2', 'owner-2', 60_000)).toBeUndefined()
    expect(db.needsRebuild()).toBe(false)
    expect(db.checkpointWal()).toBe(false)
    expect(db.expandWithBipartitePPR(new Map([[saved.id, 1.0]]), new Set([saved.id])).size).toBe(0)
    expect(db.listPendingSubagentProposals(view.sessionId)).toEqual([])

    const statsAfterClosedCalls = getRuntimeDbPoolStats()
    expect(statsAfterClosedCalls.openHandles).toBe(0)
    expect(statsAfterClosedCalls.totalOpens).toBe(opensBeforeClosedCalls)

    await expect(rm(dir, { recursive: true, force: true })).resolves.toBeUndefined()
  })
})
