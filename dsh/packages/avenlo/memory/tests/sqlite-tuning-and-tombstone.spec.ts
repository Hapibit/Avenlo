/**
 * Opt Round 4 回归与验收测试：
 * - SQLite PRAGMA 调优（`cache_size=-32000`、`temp_store=MEMORY`、`mmap_size=0` on win32/temp、`auto_vacuum=INCREMENTAL`）；
 * - `runIdleMaintenance()` 空闲维护（`optimize` + `wal_checkpoint(PASSIVE)` + `mmap_size=0` + `incremental_vacuum`）零文件锁残留；
 * - 淘汰只写表 `card_tokens` 后 `syncRecords` 零写入且 `needsRebuild()` 精确感知水位线与空库；
 * - `memory_tombstones.content_hash` 索引命中（`EXPLAIN QUERY PLAN` 零全表 `SCAN`）、旧库懒回填与 `entityKeyHashes` 零明文；
 * - `ripple_alerts` 跨重启持久化与作用域清理；
 * - 二分图 PPR 度数阻尼（低度特异实体优于高度枢纽实体）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  closeAllCoreDbs, closeCoreDb, evictCoreDbIfMissing, openCoreDb, resolveCoreDbPath, shouldDisableSqliteMmap,
} from '../src/core-db.ts'
import { initAvenloCoreSchema } from '../src/core-db-schema.ts'
import { memoryId } from '../src/durable.ts'
import { MemoryRuntimeDb, runBipartitePPR } from '../src/runtime-db.ts'
import { isTombstonedMemoryText, MemoryTombstoneStore } from '../src/tombstone-abstention.ts'
import type { MemoryRecord } from '../src/types.ts'
import { hasHistoricalTimeCue, MemoryV3Companion } from '../src/v3-companion.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'avenlo-opt-r4-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeActiveRecord(id: string, text: string, scope: MemoryRecord['scope'] = { kind: 'global' }): MemoryRecord {
  const now = '2026-12-26T00:00:00.000Z'
  const branded = memoryId(id)
  return {
    id: branded,
    factId: branded,
    serialNo: 1,
    scope,
    category: 'user_fact',
    kind: 'convention',
    domain: 'project',
    status: 'active',
    approvedBy: 'direct',
    text,
    topic: 'sqlite-tuning',
    tags: ['sqlite'],
    useCount: 0,
    createdAt: now,
    lastUsedAt: now,
    validFrom: now,
    source: { sessionId: SessionId('opt-r4-test-sess'), seqs: [1], detail: 'test', nature: 'reported' },
  }
}

afterEach(async () => {
  closeAllCoreDbs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  }
})

describe('Opt R4: SQLite pragmas, idle maintenance, and Windows NTFS mmap safety', () => {
  it('enforces mmap_size=0 on win32/temp DBs, cache_size=-32000, temp_store=2, and auto_vacuum=INCREMENTAL', async () => {
    const dir = await makeTempDir()
    const coreDb = openCoreDb(dir)

    const writePragmas = coreDb.withImmediateTx((_db, prepare) => ({
      mmapSize: (prepare('PRAGMA mmap_size').get() as { mmap_size?: number } | undefined)?.mmap_size,
      cacheSize: (prepare('PRAGMA cache_size').get() as { cache_size?: number } | undefined)?.cache_size,
      tempStore: (prepare('PRAGMA temp_store').get() as { temp_store?: number } | undefined)?.temp_store,
      autoVacuum: (prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum,
      walAutocheckpoint: (prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number } | undefined)
        ?.wal_autocheckpoint,
    }))
    expect(writePragmas.mmapSize).toBe(0)
    expect(writePragmas.cacheSize).toBe(-32000)
    expect(writePragmas.tempStore).toBe(2)
    expect(writePragmas.autoVacuum).toBe(2)
    expect(writePragmas.walAutocheckpoint).toBe(1000)

    // Reopen readonly handle to verify readonly pragmas too
    closeCoreDb(dir)
    const readPragmas = coreDb.withRead((_db, prepare) => ({
      mmapSize: (prepare('PRAGMA mmap_size').get() as { mmap_size?: number } | undefined)?.mmap_size,
      cacheSize: (prepare('PRAGMA cache_size').get() as { cache_size?: number } | undefined)?.cache_size,
      tempStore: (prepare('PRAGMA temp_store').get() as { temp_store?: number } | undefined)?.temp_store,
    }), { mmapSize: -1, cacheSize: 0, tempStore: -1 })
    expect(readPragmas.mmapSize).toBe(0)
    expect(readPragmas.cacheSize).toBe(-32000)
    expect(readPragmas.tempStore).toBe(2)

    // runIdleMaintenance succeeds and leaves zero locks after close
    const maint = coreDb.runIdleMaintenance({ vacuumPages: 64 })
    expect(maint).toEqual({ optimized: true, checkpointed: true, vacuumed: true })
    expect(evictCoreDbIfMissing(dir)).toBe(true)

    // shouldDisableSqliteMmap hardens empty, in-memory URI variants, and temp dirs
    expect(shouldDisableSqliteMmap('')).toBe(true)
    expect(shouldDisableSqliteMmap(':memory:')).toBe(true)
    expect(shouldDisableSqliteMmap('file::memory:')).toBe(true)
    expect(shouldDisableSqliteMmap('file::memory:?cache=shared')).toBe(true)
    expect(shouldDisableSqliteMmap('file:testdb?mode=memory&cache=shared')).toBe(true)
    expect(shouldDisableSqliteMmap(join(dir, 'avenlo-core.sqlite'))).toBe(true)

    coreDb.close()
    await rm(dir, { recursive: true, force: true })
  })
})

describe('Opt R4: card_tokens drop, needsRebuild accuracy, PPR hub damping, and ripple_alerts persistence', () => {
  it('genuinely drops card_tokens on fresh & upgraded DBs while needsRebuild accurately tracks commit_seq', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    expect(runtimeDb.needsRebuild()).toBe(true)

    const ws = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-r4-cards') }
    const rec1 = makeActiveRecord('r4-card-1', '本仓库统一使用 pnpm 与 SQLite WAL 持久层', ws)
    const rec2 = makeActiveRecord('r4-card-2', '数据库默认启用增量页回收与 32MB 页缓存', ws)
    expect(runtimeDb.syncRecords([rec1, rec2], 5)).toBe(true)
    expect(runtimeDb.needsRebuild()).toBe(false)
    expect(runtimeDb.needsRebuild(5)).toBe(false)
    expect(runtimeDb.needsRebuild(6)).toBe(true)

    const coreDb = openCoreDb(dir)
    const schemaCheck = coreDb.withRead((_db, prepare) => ({
      cardTokensTable: prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'card_tokens'").get(),
      entityEdges: (prepare('SELECT COUNT(*) AS c FROM card_entity_edges').get() as { c?: number } | undefined)?.c ?? 0,
    }), { cardTokensTable: { name: 'error' }, entityEdges: 0 })
    expect(schemaCheck.cardTokensTable).toBeUndefined()
    expect(schemaCheck.entityEdges).toBeGreaterThan(0)

    runtimeDb.close()
    coreDb.close()

    // Legacy DB with pre-existing card_tokens table & index must have both dropped by initAvenloCoreSchema
    const legacyDir = await makeTempDir('avenlo-opt-r4-legacy-card-tokens-')
    const legacyDb = new DatabaseSync(resolveCoreDbPath(legacyDir))
    legacyDb.exec(`
      CREATE TABLE card_tokens (card_id TEXT PRIMARY KEY, revision_hash TEXT NOT NULL, tokens_json TEXT NOT NULL);
      CREATE INDEX idx_card_tokens_token ON card_tokens(revision_hash);
      INSERT INTO card_tokens VALUES ('legacy-c1', 'rev1', '["tok"]');
    `)
    initAvenloCoreSchema(legacyDb)
    expect(legacyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'card_tokens'").get()).toBeUndefined()
    expect(legacyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_card_tokens_token'").get()).toBeUndefined()
    legacyDb.close()
  })

  it('damps high-degree hubs in runBipartitePPR so specific entity neighbors outrank hub neighbors', () => {
    const cardToEntities = new Map<string, string[]>([
      ['seed', ['ent:specific', 'ent:hub']],
      ['neighbor-specific', ['ent:specific']],
    ])
    const hubCards = ['seed']
    for (let i = 0; i < 24; i += 1) {
      const id = `hub-card-${String(i)}`
      cardToEntities.set(id, ['ent:hub'])
      hubCards.push(id)
    }
    const entityToCards = new Map<string, string[]>([
      ['ent:specific', ['seed', 'neighbor-specific']],
      ['ent:hub', hubCards],
    ])
    const scores = runBipartitePPR(new Map([['seed', 1]]), cardToEntities, entityToCards)
    const specificScore = scores.get('neighbor-specific') ?? 0
    const hubScore = scores.get('hub-card-0') ?? 0
    expect(specificScore).toBeGreaterThan(0.1)
    expect(specificScore).toBeGreaterThan(hubScore * 10)
  })

  it('persists ripple_alerts across DB reopen and supports scoped/global clearing', async () => {
    const dir = await makeTempDir()
    const db1 = new MemoryRuntimeDb(dir)
    const scopeA = 'workspace:ws-alpha'
    const scopeB = 'workspace:ws-beta'

    expect(db1.saveRippleAlerts(scopeA, [
      {
        id: 'rip-1',
        sourceMemoryId: 'mem-new-1',
        targetMemoryId: 'mem-old-1',
        severity: 'high',
        confidence: 0.92,
        payloadJson: JSON.stringify({ reason: 'npm->pnpm conflict' }),
        createdAt: '2026-12-26T01:00:00.000Z',
      },
      {
        id: 'rip-2',
        sourceMemoryId: 'mem-new-2',
        targetMemoryId: 'mem-old-2',
        severity: 'medium',
        confidence: 0.74,
        payloadJson: JSON.stringify({ reason: 'port 3000->4000' }),
        createdAt: '2026-12-26T02:00:00.000Z',
      },
    ])).toBe(true)
    expect(db1.saveRippleAlerts(scopeB, [
      {
        id: 'rip-b1',
        sourceMemoryId: 'mem-b-new',
        targetMemoryId: 'mem-b-old',
        severity: 'low',
        confidence: 0.55,
        payloadJson: JSON.stringify({ reason: 'other scope' }),
        createdAt: '2026-12-26T03:00:00.000Z',
      },
    ])).toBe(true)
    db1.close()

    // Reopen fresh instance and verify full persistence + DESC order + limit
    const db2 = new MemoryRuntimeDb(dir)
    const loadedA = db2.loadRippleAlerts(scopeA, 10)
    expect(loadedA.map(a => a.id)).toEqual(['rip-2', 'rip-1'])
    expect(loadedA[0]?.scopeKey).toBe(scopeA)
    expect(loadedA[0]?.confidence).toBeCloseTo(0.74, 5)
    expect(db2.loadRippleAlerts(scopeA, 1).map(a => a.id)).toEqual(['rip-2'])

    // Clear only scopeA, scopeB remains intact
    expect(db2.clearRippleAlerts(scopeA)).toBe(true)
    expect(db2.loadRippleAlerts(scopeA)).toEqual([])
    expect(db2.loadRippleAlerts(scopeB).map(a => a.id)).toEqual(['rip-b1'])

    // Clear all remaining
    expect(db2.clearRippleAlerts()).toBe(true)
    expect(db2.loadRippleAlerts(scopeB)).toEqual([])
    db2.close()
  })
})

describe('Opt R4: tombstone content_hash index, legacy migration backfill, and entityKeyHashes', () => {
  it('uses idx_memory_tombstones_hash_scope in EXPLAIN QUERY PLAN with zero table scan and stores zero plaintext', async () => {
    const dir = await makeTempDir()
    const coreDb = openCoreDb(dir)
    const tombStore = new MemoryTombstoneStore(dir, coreDb)
    const wsScope = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-tomb-idx') }

    const secretText = '项目数据库 PostgreSQL 端口 5432 密文口令 topsecret-r4-8848'
    const created = await tombStore.recordForget([{
      id: memoryId('mem-secret-1'),
      text: secretText,
      scope: wsScope,
      category: 'user_fact',
      topic: 'db-config',
      tags: ['postgres'],
    }], 'user-forget')
    expect(created).toHaveLength(1)
    const entry = created[0]
    expect(entry).toBeDefined()
    expect(entry?.entityKeyHashes?.length ?? 0).toBeGreaterThan(0)
    expect(JSON.stringify(entry)).not.toContain('topsecret-r4-8848')
    expect(JSON.stringify(entry)).not.toContain('PostgreSQL')

    const planDetails = coreDb.withRead((_db, prepare) => {
      const rows = prepare(
        'EXPLAIN QUERY PLAN SELECT payload_json FROM memory_tombstones WHERE content_hash = ? AND scope_key = ? ORDER BY rowid DESC LIMIT 8',
      ).all(entry?.contentHash ?? '', 'workspace:ws-tomb-idx') as { detail?: string }[]
      return rows.map(r => r.detail ?? '').join(' | ')
    }, '')
    expect(planDetails).toContain('idx_memory_tombstones_hash_scope')
    expect(planDetails).not.toMatch(/\bSCAN\s+memory_tombstones\b/iu)

    tombStore.close()
    coreDb.close()
  })

  it('migrates legacy memory_tombstones without content_hash, lazily backfills NULL hashes, and deduplicates over 2k rows', async () => {
    const dir = await makeTempDir()
    const dbPath = resolveCoreDbPath(dir)

    // Create a legacy DB lacking the content_hash column and insert one legacy row
    const legacyRaw = new DatabaseSync(dbPath)
    legacyRaw.exec(`
      CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memory_tombstones (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        category TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `)
    // Seed via a temporary tombstone entry shape matching legacy rows (NULL content_hash after ALTER)
    const legacyProbeStore = new MemoryTombstoneStore(await makeTempDir('avenlo-probe-'))
    const sample = await legacyProbeStore.recordForget([{
      id: memoryId('legacy-m1'),
      text: '遗留旧库条目：旧接口地址 http://legacy-old.local:9000',
      scope: { kind: 'global' },
      category: 'user_fact',
    }])
    const legacyEntry = sample[0]
    expect(legacyEntry).toBeDefined()
    legacyProbeStore.close()

    legacyRaw.prepare(
      'INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      legacyEntry?.id ?? 'tomb_legacy',
      'legacy-m1',
      'global',
      'user_fact',
      '2026-01-01T00:00:00.000Z',
      JSON.stringify(legacyEntry),
    )
    // Upgrade legacy DB via initAvenloCoreSchema -> adds content_hash column + index cleanly
    initAvenloCoreSchema(legacyRaw)
    legacyRaw.close()

    const coreDb = openCoreDb(dir)
    const tombStore = new MemoryTombstoneStore(dir, coreDb)

    // Re-forgetting the exact same text merges legacy-m1 into memoryIds via backfilled content_hash index
    const merged = await tombStore.recordForget([{
      id: memoryId('legacy-m2'),
      text: '遗留旧库条目：旧接口地址 http://legacy-old.local:9000',
      scope: { kind: 'global' },
      category: 'user_fact',
    }])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.memoryIds).toEqual(['legacy-m1', 'legacy-m2'])

    const nullHashes = coreDb.withRead((_db, prepare) => (
      (prepare('SELECT COUNT(*) AS c FROM memory_tombstones WHERE content_hash IS NULL').get() as { c?: number } | undefined)?.c ?? -1
    ), -1)
    expect(nullHashes).toBe(0)

    // Seed 2,000 tombstones and verify indexed dedup in recordForgetInTx stays fast
    const wsScope = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-tomb-2k') }
    coreDb.withImmediateTx((db, prepare) => {
      const batch = Array.from({ length: 2000 }, (_, i) => ({
        id: memoryId(`tb2k-${String(i)}`),
        text: `已遗忘的历史事实条目 ${String(i)}：旧服务地址 http://legacy-${String(i)}.local:8080/api`,
        scope: wsScope,
        category: 'user_fact' as const,
      }))
      tombStore.recordForgetInTx(db, prepare, batch, 'seed-2k')
    })

    const t0 = performance.now()
    coreDb.withImmediateTx((db, prepare) => {
      for (let i = 0; i < 20; i += 1) {
        tombStore.recordForgetInTx(db, prepare, [{
          id: memoryId(`tb2k-dup-${String(i)}`),
          text: `已遗忘的历史事实条目 ${String(i * 17)}：旧服务地址 http://legacy-${String(i * 17)}.local:8080/api`,
          scope: wsScope,
          category: 'user_fact',
        }], 'dedup-2k')
      }
    })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(200)

    tombStore.close()
    coreDb.close()
  })

  it('strips zero-width/format characters (\\p{Cf}) so invisible chars cannot resurrect a forgotten secret', async () => {
    const dir = await makeTempDir()
    const coreDb = openCoreDb(dir)
    const tombStore = new MemoryTombstoneStore(dir, coreDb)
    const wsScope = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-zw-guard') }

    const forgotten = await tombStore.recordForget([{
      id: memoryId('mem-zw-1'),
      text: '项目生产环境密令为 alpha-secret-9981',
      scope: wsScope,
      category: 'user_fact',
    }], 'user-forget')
    expect(forgotten).toHaveLength(1)

    const disguised = '项目生产环境密令为 al\u200Bpha-\u200Csec\u200Dret-\uFEFF9981'
    expect(tombStore.isTombstoned(disguised, wsScope)).toBe(true)
    expect(isTombstonedMemoryText(disguised, tombStore.list(), wsScope)).toBe(true)

    // Re-forgetting disguised text produces the exact same contentHash and merges memoryIds
    const merged = await tombStore.recordForget([{
      id: memoryId('mem-zw-2'),
      text: disguised,
      scope: wsScope,
      category: 'user_fact',
    }], 'user-forget')
    expect(merged[0]?.contentHash).toBe(forgotten[0]?.contentHash)
    expect(merged[0]?.memoryIds).toEqual(['mem-zw-1', 'mem-zw-2'])

    tombStore.close()
    coreDb.close()
  })
})

describe('Opt R4 fix: atomic forget purge for ripple_alerts, legacy cue/turn rows, and historical time cue', () => {
  it('purges ripple_alerts matching supersededRecordId atomically in recordForgetInTx so supersededText never leaks', async () => {
    const dir = await makeTempDir()
    const coreDb = openCoreDb(dir)
    const runtimeDb = new MemoryRuntimeDb(dir, { coreDb })
    const v3 = new MemoryV3Companion(dir, { coreDb, runtimeDb })
    const wsScope = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-ripple-forget') }

    const oldRec = makeActiveRecord('mem-old-sup', '旧数据库地址是 secret-db-old.internal:5432', wsScope)
    const newRec = makeActiveRecord('mem-new-trig', '项目已迁移到新数据库 new-db.internal:5432', wsScope)
    const downstreamRec = makeActiveRecord('mem-downstream-1', '脚本连接 secret-db-old.internal:5432 导出报表', wsScope)

    const persistedAlert = {
      id: 'rip-sup-leak-1',
      createdAt: '2026-12-26T05:00:00.000Z',
      scope: wsScope,
      triggerRecordId: newRec.id,
      triggerText: newRec.text,
      supersededRecordId: oldRec.id,
      supersededText: oldRec.text,
      proposals: [{
        targetRecordId: downstreamRec.id,
        targetText: downstreamRec.text,
        causedByRecordId: newRec.id,
        newFactText: newRec.text,
        classification: 'contradicted_consequence' as const,
        suggestedAction: 'invalidate' as const,
        reason: 'old host replaced',
        hopDistance: 1 as const,
        sharedEntities: ['port:5432'],
      }],
    }
    expect(runtimeDb.saveRippleAlerts('workspace:ws-ripple-forget', [{
      id: persistedAlert.id,
      sourceMemoryId: newRec.id,
      targetMemoryId: downstreamRec.id,
      severity: 'contradicted_consequence',
      confidence: 0.92,
      payloadJson: JSON.stringify(persistedAlert),
      createdAt: persistedAlert.createdAt,
    }])).toBe(true)

    const beforeRecords: MemoryRecord[] = [
      { ...oldRec, status: 'superseded' },
      { ...newRec, replaces: oldRec.id },
      downstreamRec,
    ]
    expect(v3.listRippleAlerts(beforeRecords)).toHaveLength(1)

    // Rollback inside same tx leaves ripple_alerts intact (proves same-tx atomicity)
    expect(() => {
      coreDb.withImmediateTx((db, prepare) => {
        v3.recordForgetInTx(db, prepare, [oldRec], 'forget')
        throw new Error('simulated-tx-abort')
      })
    }).toThrow('simulated-tx-abort')
    expect(runtimeDb.loadRippleAlerts('workspace:ws-ripple-forget')).toHaveLength(1)

    // Commit recordForgetInTx purges ripple_alerts + writes tombstone atomically in the same tx
    coreDb.withImmediateTx((db, prepare) => {
      v3.recordForgetInTx(db, prepare, [oldRec], 'forget')
    })
    expect(runtimeDb.loadRippleAlerts('workspace:ws-ripple-forget')).toEqual([])

    v3.applyForgetPostCommit([oldRec.id])
    const afterRecords: MemoryRecord[] = [
      { ...oldRec, status: 'deleted' },
      { ...newRec, replaces: oldRec.id },
      downstreamRec,
    ]
    expect(v3.listRippleAlerts(afterRecords)).toEqual([])

    // Fresh restarted instance must also see 0 ripple alerts and never leak supersededText
    const v3Restarted = new MemoryV3Companion(dir)
    expect(v3Restarted.listRippleAlerts(afterRecords)).toEqual([])
    v3Restarted.close()
    v3.close()
    coreDb.close()
  })

  it('purges linked and legacy memory_ids_json=[] cue/turn rows atomically inside recordForgetInTx', async () => {
    const dir = await makeTempDir()
    const coreDb = openCoreDb(dir)
    const v3 = new MemoryV3Companion(dir, { coreDb })
    const wsScope = { kind: 'workspace' as const, workspaceId: WorkspaceId('ws-ep-forget') }

    const linkedCue = v3.episodic.appendEpisode({
      kind: 'cue',
      sessionId: 'sess-tx-1',
      seq: 7,
      summary: '记住用户的私钥助记词线索 obsidian-vault-key',
      tags: ['安全'],
    })
    expect(linkedCue).toBeDefined()

    // Insert legacy/unlinked cue & turn rows with memory_ids_json = '[]' directly into SQLite
    coreDb.withImmediateTx((_db, prepare) => {
      const insertEp = prepare(`
        INSERT INTO episodic_events
          (id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, summary_hash, tags_json, memory_ids_json, scene, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertFts = prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)')
      const nowIso = '2026-12-26T06:00:00.000Z'
      const nowMs = Date.parse(nowIso)

      insertEp.run('ep-legacy-content', nowIso, nowMs, 'sess-legacy-a', 'ws-ep-forget', 'turn', '我的备用保险箱密码是 vault-omega-7741', 'h-leg-1', '[]', '[]', '', nowIso)
      insertFts.run('ep-legacy-content', 'vault-omega-7741 保险箱 密码')

      insertEp.run('ep-legacy-seqtag', nowIso, nowMs + 1, 'sess-tx-1', 'ws-ep-forget', 'cue', '刚才提到了那个私密记录', 'h-leg-2', '["seq:7"]', '[]', '', nowIso)
      insertFts.run('ep-legacy-seqtag', '刚才 提到 私密 记录')

      insertEp.run('ep-legacy-keep', nowIso, nowMs + 2, 'sess-tx-1', 'ws-ep-forget', 'turn', '今天升级了 Vite 构筑插件', 'h-leg-3', '["seq:99"]', '[]', '', nowIso)
      insertFts.run('ep-legacy-keep', 'vite 构筑 插件')
    })

    const forgottenRec: MemoryRecord = {
      ...makeActiveRecord('mem-ep-secret', '我的备用保险箱密码是 vault-omega-7741', wsScope),
      source: { sessionId: SessionId('sess-tx-1'), seqs: [7], detail: 'user', nature: 'reported' },
    }

    coreDb.withImmediateTx((db, prepare) => {
      v3.recordForgetInTx(db, prepare, [forgottenRec], 'forget')
    })

    const remainingIds = v3.episodic.queryEpisodes({ limit: 20 })
      .filter(ep => ep.kind !== 'forget')
      .map(ep => ep.id)
    expect(remainingIds).toEqual(['ep-legacy-keep'])
    expect(v3.episodic.queryEpisodes({ query: 'vault-omega-7741' })).toEqual([])
    expect(v3.episodic.queryEpisodes({ query: 'obsidian-vault-key' })).toEqual([])

    const ftsLeft = coreDb.withRead((_db, prepare) => (
      (prepare("SELECT event_id FROM episodic_events_fts WHERE event_id IN ('ep-legacy-content', 'ep-legacy-seqtag')").all() as { event_id: string }[])
    ), [])
    expect(ftsLeft).toEqual([])

    v3.close()
    coreDb.close()
  })

  it('reuses validity.ts hasHistoricalTimeCue in v3-companion without future-year drift', () => {
    const nowIso = '2026-12-26T00:00:00.000Z'
    expect(hasHistoricalTimeCue('what is our roadmap in 2028', nowIso)).toBe(false)
    expect(hasHistoricalTimeCue('we shipped this in 2024', nowIso)).toBe(true)
    expect(hasHistoricalTimeCue('我以前住在哪里', nowIso)).toBe(true)
  })
})
