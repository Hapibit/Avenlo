import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllCoreDbs, getCoreDbPoolStats, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { initAvenloCoreSchema } from '../src/core-db-schema.ts'
import { loadCoreMemoryState } from '../src/core-memory-dao.ts'
import { MemoryRuntimeDb } from '../src/runtime-db.ts'
import { verifyMemoryLedger } from '../src/store-health.ts'
import { MemoryStore } from '../src/store.ts'
import { corruptCoreDbFile } from './core-sqlite-test-helpers.ts'

const dirs: string[] = []

afterEach(async () => {
  closeAllCoreDbs()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('core-db durable read fail-closed and zero-disk-write contracts', () => {
  it('returns empty state without creating avenlo-core.sqlite on missing file and fails closed on corrupt bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-core-durable-'))
    dirs.push(dir)
    const coreDb = openCoreDb(dir)

    // Missing database file returns empty state with ZERO disk writes
    const emptyState = loadCoreMemoryState(coreDb)
    expect(emptyState.memories.records).toEqual([])
    expect(emptyState.recent.notes).toEqual([])
    expect(emptyState.preferences.items).toEqual([])
    expect(existsSync(resolveCoreDbPath(dir))).toBe(false)

    // Corrupt database bytes throw immediately (Fail-Closed) without silently wiping
    await corruptCoreDbFile(dir, '{broken non-sqlite payload')
    expect(() => loadCoreMemoryState(coreDb)).toThrow()
    coreDb.close()
  })

  it('configures WAL mode with busy_timeout >= 5000 for resilient concurrent readers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-core-wal-'))
    dirs.push(dir)
    const coreDb = openCoreDb(dir)
    const pragmas = coreDb.withImmediateTx((_db, prepare) => ({
      journalMode: (prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode,
      busyTimeout: (prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)?.timeout,
      foreignKeys: (prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined)?.foreign_keys,
    }))
    expect(pragmas.journalMode?.toLowerCase()).toBe('wal')
    expect(pragmas.busyTimeout).toBeGreaterThanOrEqual(5000)
    expect(pragmas.foreignKeys).toBe(1)
    coreDb.close()
  })

  it('opens avenlo-core.sqlite pre-created with only companion partial memories table without writing, then upgrades on first write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-core-partial-'))
    dirs.push(dir)
    const dbPath = resolveCoreDbPath(dir)
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE core_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE companion_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        category TEXT NOT NULL,
        kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        scope_id TEXT,
        text TEXT NOT NULL,
        serial_no INTEGER,
        valid_from TEXT,
        valid_to TEXT,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `)
    raw.close()

    const coreDb = openCoreDb(dir)
    const state = loadCoreMemoryState(coreDb)
    expect(state.memories.records).toEqual([])
    expect(state.docRev).toBe(0)
    expect(state.commitSeq).toBe(0)

    // Must remain strictly read-only until first write (no memory_meta created on open)
    const hasMetaBeforeWrite = coreDb.withRead((_db, prepare) => (
      prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() !== undefined
    ), false)
    expect(hasMetaBeforeWrite).toBe(false)

    const store = await MemoryStore.open(dir)
    // Must stay strictly read-only even after MemoryStore.open() (no memory_meta created on open)
    const hasMetaAfterStoreOpen = coreDb.withRead((_db, prepare) => (
      prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() !== undefined
    ), false)
    expect(hasMetaAfterStoreOpen).toBe(false)
    const ledgerBeforeWrite = await verifyMemoryLedger(dir)
    expect(ledgerBeforeWrite).toEqual({ ok: true, records: 0, drafts: 0, evolutions: 0, issues: [] })
    const overview = store.ownerOverview('all', 0, 0, 0, 0)
    expect(overview.approved).toEqual([])
    expect(overview.pending).toEqual([])

    const sid = SessionId('partial-schema-session')
    const write = await store.remember({
      category: 'user_fact',
      text: '偏好使用简洁中文回复',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: '用户口述', nature: 'reported' },
    }, { sessionId: sid })
    expect(write.record?.text).toBe('偏好使用简洁中文回复')
    store.close()
    coreDb.close()

    const reopened = await MemoryStore.open(dir)
    expect(reopened.ownerOverview('all', 0, 0, 0, 0).approved).toHaveLength(1)
    reopened.close()
  })

  it('fails closed when memory_meta and memories schema state is inconsistent or corrupt', async () => {
    // 1. memories has rows but memory_meta is missing
    const dirRowsNoMeta = await mkdtemp(join(tmpdir(), 'avenlo-core-rows-nometa-'))
    dirs.push(dirRowsNoMeta)
    const db1 = new DatabaseSync(resolveCoreDbPath(dirRowsNoMeta))
    db1.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
        valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
      );
      INSERT INTO memories VALUES ('m1', 'active', 'user_fact', 'profile', 'global', NULL, 'hi', 1, NULL, NULL, '2026-01-01T00:00:00.000Z', '{}');
    `)
    db1.close()
    const coreDb1 = openCoreDb(dirRowsNoMeta)
    expect(() => loadCoreMemoryState(coreDb1)).toThrow(/memory_meta/)
    coreDb1.close()

    // 2. memory_meta exists but memories table is missing
    const dirMetaNoMemories = await mkdtemp(join(tmpdir(), 'avenlo-core-meta-nomem-'))
    dirs.push(dirMetaNoMemories)
    const db2 = new DatabaseSync(resolveCoreDbPath(dirMetaNoMemories))
    db2.exec('CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    db2.close()
    const coreDb2 = openCoreDb(dirMetaNoMemories)
    expect(() => loadCoreMemoryState(coreDb2)).toThrow(/memories/)
    coreDb2.close()

    // 3. memory_meta + memories exist but sibling memory_drafts table is missing
    const dirMissingDrafts = await mkdtemp(join(tmpdir(), 'avenlo-core-nodrafts-'))
    dirs.push(dirMissingDrafts)
    const db3 = new DatabaseSync(resolveCoreDbPath(dirMissingDrafts))
    db3.exec(`
      CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
        valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
      );
    `)
    db3.close()
    const coreDb3 = openCoreDb(dirMissingDrafts)
    expect(() => loadCoreMemoryState(coreDb3)).toThrow(/memory_drafts/)
    coreDb3.close()

    // 4. Orphan sibling table exists without memories or memory_meta
    const dirOrphanSibling = await mkdtemp(join(tmpdir(), 'avenlo-core-orphan-sibling-'))
    dirs.push(dirOrphanSibling)
    const db4 = new DatabaseSync(resolveCoreDbPath(dirOrphanSibling))
    db4.exec('CREATE TABLE memory_drafts (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);')
    db4.close()
    const coreDb4 = openCoreDb(dirOrphanSibling)
    expect(() => loadCoreMemoryState(coreDb4)).toThrow(/memories/)
    coreDb4.close()

    // 5. Empty memories + orphan memory_ops or memory_tombstones without memory_meta must fail closed
    for (const orphanSql of [
      'CREATE TABLE memory_ops (op_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);',
      'CREATE TABLE memory_tombstones (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);',
    ]) {
      const dirOrphanExtra = await mkdtemp(join(tmpdir(), 'avenlo-core-orphan-extra-'))
      dirs.push(dirOrphanExtra)
      const dbExtra = new DatabaseSync(resolveCoreDbPath(dirOrphanExtra))
      dbExtra.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
          scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
          valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        ${orphanSql}
      `)
      dbExtra.close()
      const coreDbExtra = openCoreDb(dirOrphanExtra)
      expect(() => loadCoreMemoryState(coreDbExtra)).toThrow(/memory_meta/)
      coreDbExtra.close()
    }

    // 6. Missing any of the 4 non-SELECTed sibling tables (cues, tombstones, ripple_dismissals, ops) must still fail closed.
    for (const missingTable of ['memory_cues', 'memory_tombstones', 'memory_ripple_dismissals', 'memory_ops'] as const) {
      const dirMissingSibling = await mkdtemp(join(tmpdir(), `avenlo-core-no-${missingTable}-`))
      dirs.push(dirMissingSibling)
      const dbMissing = new DatabaseSync(resolveCoreDbPath(dirMissingSibling))
      initAvenloCoreSchema(dbMissing)
      dbMissing.exec(`DROP TABLE ${missingTable};`)
      dbMissing.close()
      const coreDbMissing = openCoreDb(dirMissingSibling)
      expect(() => loadCoreMemoryState(coreDbMissing), `missing ${missingTable}`).toThrow(new RegExp(`missing ${missingTable} table`))
      coreDbMissing.close()
    }
  })

  it('propagates real readonly open errors, recovers once on dirty-WAL errors without creating tables, and avoids handle thrashing on partial schemas', async () => {
    // 1. Missing DB stays silent for readonly onError; corrupt DB forwards the real open error.
    const dirMissing = await mkdtemp(join(tmpdir(), 'avenlo-core-ro-missing-'))
    dirs.push(dirMissing)
    const missingDb = openCoreDb(dirMissing)
    let missingErr: unknown
    expect(missingDb.withDb('readonly', (_db, prepare) => prepare('SELECT 1').get(), (err) => { missingErr = err })).toBeUndefined()
    expect(missingErr).toBeUndefined()
    missingDb.close()

    const dirCorrupt = await mkdtemp(join(tmpdir(), 'avenlo-core-ro-corrupt-'))
    dirs.push(dirCorrupt)
    await corruptCoreDbFile(dirCorrupt, 'not-a-valid-sqlite-file')
    const corruptDb = openCoreDb(dirCorrupt)
    let corruptErr: unknown
    expect(corruptDb.withDb('readonly', (_db, prepare) => prepare('SELECT 1').get(), (err) => { corruptErr = err })).toBeUndefined()
    expect(corruptErr).toBeInstanceOf(Error)
    expect((corruptErr as Error).message).toMatch(/not a database/iu)
    // Corrupt DB must NOT trigger WAL recovery fallback
    const recoverSpyCorrupt = vi.spyOn(corruptDb, 'recoverWalForRead')
    expect(() => loadCoreMemoryState(corruptDb)).toThrow(/not a database/iu)
    expect(recoverSpyCorrupt).not.toHaveBeenCalled()
    recoverSpyCorrupt.mockRestore()
    corruptDb.close()

    // 2. Partial 15-table-style DB: simulated recoverable readonly WAL error triggers recoverWalForRead() once without creating memory_meta
    const dirPartial = await mkdtemp(join(tmpdir(), 'avenlo-core-partial-noreopen-'))
    dirs.push(dirPartial)
    const partialPath = resolveCoreDbPath(dirPartial)
    const raw = new DatabaseSync(partialPath)
    raw.exec(`
      CREATE TABLE core_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE companion_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
        valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
      );
    `)
    raw.close()

    const partialDb = openCoreDb(dirPartial)
    const realWithDb = partialDb.withDb.bind(partialDb)
    let injectedOnce = false
    vi.spyOn(partialDb, 'withDb').mockImplementation((mode, fn, onError) => {
      if (!injectedOnce && mode === 'readonly') {
        injectedOnce = true
        onError?.(Object.assign(new Error('attempt to write a readonly database'), { errstr: 'SQLITE_READONLY_RECOVERY' }))
        return undefined
      }
      return realWithDb(mode, fn, onError)
    })
    const recoverSpy = vi.spyOn(partialDb, 'recoverWalForRead')
    // allowRecovery: false must NOT invoke recoverWalForRead() even on recoverable readonly WAL error
    expect(() => loadCoreMemoryState(partialDb, { allowRecovery: false })).toThrow(/attempt to write a readonly database/iu)
    expect(recoverSpy).not.toHaveBeenCalled()
    // Reset injectedOnce and verify SyntaxError containing 'wal'/'busy' NEVER triggers recoverWalForRead()
    vi.spyOn(partialDb, 'withDb').mockImplementationOnce((_mode, _fn, onError) => {
      onError?.(new SyntaxError('unexpected wal busy token'))
      return undefined
    })
    expect(() => loadCoreMemoryState(partialDb)).toThrow(/unexpected wal busy token/iu)
    expect(recoverSpy).not.toHaveBeenCalled()
    // Default allowRecovery: true recovers once
    injectedOnce = false
    const recovered = loadCoreMemoryState(partialDb)
    expect(recovered.memories.records).toEqual([])
    expect(recoverSpy).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()

    const hasMetaAfterRecover = partialDb.withRead((_db, prepare) => (
      prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() !== undefined
    ), false)
    expect(hasMetaAfterRecover).toBe(false)

    // 3. Derived runtime-db queries on partial DB cause ZERO extra handle reopens/evictions
    const runtimeDb = new MemoryRuntimeDb(dirPartial, { coreDb: partialDb })
    const beforeStats = getCoreDbPoolStats()
    expect(runtimeDb.tryGetMetaCommitSeq(true)).toBe(0)
    expect(runtimeDb.tryGetModelIndexRevision(true)).toBe('')
    expect(runtimeDb.tryLoadModelIndexMap(true)?.size).toBe(0)
    expect(runtimeDb.needsRebuild()).toBe(true)
    expect(runtimeDb.loadRetrievalStats().size).toBe(0)
    expect(runtimeDb.loadVectorsBatch([{ id: 'm1', revision: 'r1' }], 'fp').size).toBe(0)
    expect(runtimeDb.loadBeliefStates().size).toBe(0)
    expect(runtimeDb.getMetaValue('commit_seq')).toBeUndefined()
    expect(runtimeDb.isConsolidationLeaseValid({ scopeKey: 's', fencingToken: 1, ownerId: 'o', expiresAtMs: Date.now() + 1000 })).toBe(false)
    expect(runtimeDb.listPendingSubagentProposals('root')).toEqual([])
    const afterStats = getCoreDbPoolStats()
    expect(afterStats.totalOpens).toBe(beforeStats.totalOpens)
    expect(partialDb.withRead((_db, prepare) => (
      prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() !== undefined
    ), false)).toBe(false)
    // recoverWalForRead() must refuse to close an active transaction handle
    partialDb.withImmediateTx(() => {
      expect(partialDb.recoverWalForRead()).toBe(false)
    })
    partialDb.close()
  })

  it('keeps companion and pet standalone DDLs bidirectionally SQL-aligned with memory master schema', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const extractExportedSql = (relPath: string, constName: string): string => {
      const src = readFileSync(resolve(here, relPath), 'utf8')
      const match = src.match(new RegExp(`export const ${constName} = \`([\\s\\S]*?)\``))
      expect(match?.[1], `${constName} in ${relPath}`).toBeDefined()
      return match![1]!
    }
    const normalizeSql = (sql: string): string => sql
      .replace(/\s+/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .replace(/\s+,/g, ',')
      .replace(/;+$/g, '')
      .trim()
    const inspectDb = (init: (db: DatabaseSync) => void) => {
      const db = new DatabaseSync(':memory:')
      init(db)
      const rows = db.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
      ).all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>
      const tables = new Map<string, string>()
      const indexes = new Map<string, { readonly tblName: string; readonly sql: string }>()
      const triggers = new Map<string, { readonly tblName: string; readonly sql: string }>()
      for (const row of rows) {
        const normalized = normalizeSql(row.sql)
        if (row.type === 'table') tables.set(row.name, normalized)
        else if (row.type === 'index') indexes.set(row.name, { tblName: row.tbl_name, sql: normalized })
        else if (row.type === 'trigger') triggers.set(row.name, { tblName: row.tbl_name, sql: normalized })
      }
      db.close()
      return { tables, indexes, triggers }
    }

    const master = inspectDb((db) => { initAvenloCoreSchema(db) })
    const companionSql = extractExportedSql('../../companion/src/core-db-client.ts', 'COMPANION_CORE_SCHEMA_SQL')
    const petSql = extractExportedSql('../../pet/src/core-db-client.ts', 'PET_CORE_SCHEMA_SQL')
    for (const [label, sql] of [['companion', companionSql], ['pet', petSql]] as const) {
      const sub = inspectDb((db) => { db.exec(sql) })
      for (const [table, tableSql] of sub.tables) {
        expect(master.tables.get(table), `${label} table ${table} SQL vs master`).toBe(tableSql)
      }
      for (const [idx, info] of sub.indexes) {
        expect(master.indexes.get(idx), `${label} index ${idx} vs master`).toEqual(info)
      }
      for (const [trg, info] of sub.triggers) {
        expect(master.triggers.get(trg), `${label} trigger ${trg} vs master`).toEqual(info)
      }
      // Reverse check: every master index & trigger attached to a shared table MUST also exist identically in sub.
      for (const [idx, info] of master.indexes) {
        if (sub.tables.has(info.tblName)) {
          expect(sub.indexes.get(idx), `master index ${idx} on ${info.tblName} missing/drifted in ${label}`).toEqual(info)
        }
      }
      for (const [trg, info] of master.triggers) {
        if (sub.tables.has(info.tblName)) {
          expect(sub.triggers.get(trg), `master trigger ${trg} on ${info.tblName} missing/drifted in ${label}`).toEqual(info)
        }
      }
    }
  })
})
