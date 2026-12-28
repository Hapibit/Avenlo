import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  asQqUserId,
  bridgeOwnerMemoryToCoreInTx,
  buildPokeReply,
  invalidateCoreMemoryByIdInTx,
  QqChatService,
  QqMemoryAdapter,
  QqOutboundRateLimiter,
  queryCoreOwnerMemories,
  resolveQqTurnPrincipal,
  type CompanionLiveContext,
  type SqlDatabaseLike,
  type SqlPrepareFn,
} from '../src/runtime.ts'
import { isTombstonedInCoreDbInTx, recordCoreTombstonesInTx } from '../src/memory-tombstone-guard.ts'
import { QQ_CORE_MEMORY_BRIDGE_DDL } from '../src/owner-memory-bridge.ts'
import { resolveSqlRunner } from '../src/types.ts'

function createCoreMemoryTestDb(initialDocRev = 5): {
  readonly raw: DatabaseSync
  readonly prepare: SqlPrepareFn
  readonly readMetaNumber: (key: string) => number
  readonly listTombstones: () => Array<{
    readonly id: string
    readonly memory_id: string
    readonly scope_key: string
    readonly payload_json: string
  }>
} {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO memory_meta (key, value) VALUES ('doc_rev', '${String(initialDocRev)}');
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
    CREATE TABLE memory_tombstones (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    ${QQ_CORE_MEMORY_BRIDGE_DDL}
  `)
  const dbLike: SqlDatabaseLike = raw
  const prepare: SqlPrepareFn = sql => dbLike.prepare(sql)
  const readMetaNumber = (key: string): number => {
    const row = raw.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)
    const rawVal = row && typeof row.value === 'string' ? Number(row.value) : 0
    return Number.isSafeInteger(rawVal) ? rawVal : 0
  }
  const listTombstones = () => {
    const rows = raw.prepare('SELECT id, memory_id, scope_key, payload_json FROM memory_tombstones ORDER BY rowid ASC').all()
    return rows.map(r => ({
      id: typeof r.id === 'string' ? r.id : '',
      memory_id: typeof r.memory_id === 'string' ? r.memory_id : '',
      scope_key: typeof r.scope_key === 'string' ? r.scope_key : '',
      payload_json: typeof r.payload_json === 'string' ? r.payload_json : '',
    }))
  }
  return { raw, prepare, readMetaNumber, listTombstones }
}

function insertMemoryRow(
  raw: DatabaseSync,
  row: {
    readonly id: string
    readonly status: 'active' | 'superseded' | 'invalidated' | 'deleted'
    readonly text: string
    readonly supersededBy?: string | undefined
    readonly category?: string | undefined
    readonly scopeKind?: 'global' | 'workspace' | 'session' | undefined
    readonly scopeId?: string | null | undefined
  },
): void {
  const nowIso = '2026-12-24T12:00:00.000Z'
  const payload = {
    id: row.id,
    status: row.status,
    text: row.text,
    ...(row.supersededBy ? { supersededBy: row.supersededBy } : {}),
  }
  raw.prepare(
    `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
     VALUES (?, ?, ?, 'profile', ?, ?, ?, 1, ?, NULL, ?, ?)`,
  ).run(
    row.id,
    row.status,
    row.category ?? 'user_fact',
    row.scopeKind ?? 'global',
    row.scopeId ?? null,
    row.text,
    nowIso,
    nowIso,
    JSON.stringify(payload),
  )
}

describe('owner-memory-bridge: invalidateCoreMemoryByIdInTx broken & cyclic superseded chains', () => {
  it('persists zero-plaintext tombstones, bumps doc_rev and tombstones_rev, and blocks resurrection on a broken superseded chain (missing successor)', () => {
    const { raw, prepare, readMetaNumber, listTombstones } = createCoreMemoryTestDb(5)
    try {
      insertMemoryRow(raw, {
        id: 'qq-owner:e1:10',
        status: 'superseded',
        text: '我对芒果严重过敏',
        supersededBy: 'desk_missing_successor',
      })

      const invalidatedActive = invalidateCoreMemoryByIdInTx(prepare, 'qq-owner:e1:10', 1_700_000_000_000)
      expect(invalidatedActive).toBe(false)
      expect(readMetaNumber('doc_rev')).toBe(6)
      expect(readMetaNumber('tombstones_rev')).toBe(1)

      const tombstones = listTombstones()
      expect(tombstones).toHaveLength(1)
      expect(tombstones[0]?.memory_id).toBe('qq-owner:e1:10')
      expect(tombstones[0]?.payload_json).not.toContain('芒果')
      expect(tombstones[0]?.payload_json).not.toContain('过敏')
      expect(isTombstonedInCoreDbInTx(prepare, '我对芒果严重过敏')).toBe(true)

      // Resurrection via QQ owner bridge MUST be blocked
      expect(
        bridgeOwnerMemoryToCoreInTx(prepare, {
          qqMemoryId: 11,
          ownerQqId: asQqUserId('10001'),
          ownerEpoch: 1,
          content: '我对芒果严重过敏',
          nowMs: 1_700_000_001_000,
        }),
      ).toBeNull()
    } finally {
      raw.close()
    }
  })

  it('persists tombstones for every traversed node and bumps doc_rev when a superseded chain terminates at a deleted row or cycles', () => {
    const { raw, prepare, readMetaNumber, listTombstones } = createCoreMemoryTestDb(10)
    try {
      // 1. Multi-hop broken chain terminating in an already-deleted successor
      insertMemoryRow(raw, {
        id: 'chain_1',
        status: 'superseded',
        text: '我住在成都武侯区',
        supersededBy: 'chain_2',
      })
      insertMemoryRow(raw, {
        id: 'chain_2',
        status: 'superseded',
        text: '我住在成都高新区',
        supersededBy: 'chain_deleted',
      })
      insertMemoryRow(raw, {
        id: 'chain_deleted',
        status: 'deleted',
        text: '已删除节点',
      })

      expect(invalidateCoreMemoryByIdInTx(prepare, 'chain_1', 1_700_000_100_000)).toBe(false)
      expect(readMetaNumber('doc_rev')).toBe(11)
      expect(readMetaNumber('tombstones_rev')).toBe(1)
      expect(listTombstones().map(t => t.memory_id)).toEqual(['chain_1', 'chain_2'])
      expect(isTombstonedInCoreDbInTx(prepare, '我住在成都武侯区')).toBe(true)
      expect(isTombstonedInCoreDbInTx(prepare, '我住在成都高新区')).toBe(true)

      // 2. Cyclic superseded chain: cyc_1 -> cyc_2 -> cyc_1
      insertMemoryRow(raw, {
        id: 'cyc_1',
        status: 'superseded',
        text: '我习惯每天喝无糖美式咖啡',
        supersededBy: 'cyc_2',
      })
      insertMemoryRow(raw, {
        id: 'cyc_2',
        status: 'superseded',
        text: '我每天早上喝冷萃黑咖啡',
        supersededBy: 'cyc_1',
      })

      expect(invalidateCoreMemoryByIdInTx(prepare, 'cyc_1', 1_700_000_200_000)).toBe(false)
      expect(readMetaNumber('doc_rev')).toBe(12)
      expect(readMetaNumber('tombstones_rev')).toBe(2)

      const allTombstones = listTombstones()
      expect(allTombstones.map(t => t.memory_id)).toEqual(['chain_1', 'chain_2', 'cyc_1', 'cyc_2'])
      for (const tomb of allTombstones) {
        expect(tomb.payload_json).not.toContain('咖啡')
        expect(tomb.payload_json).not.toContain('成都')
      }
      expect(isTombstonedInCoreDbInTx(prepare, '我习惯每天喝无糖美式咖啡')).toBe(true)
      expect(isTombstonedInCoreDbInTx(prepare, '我每天早上喝冷萃黑咖啡')).toBe(true)

      // Both cyclic texts remain blocked from resurrection
      expect(
        bridgeOwnerMemoryToCoreInTx(prepare, {
          qqMemoryId: 21,
          ownerQqId: asQqUserId('10001'),
          ownerEpoch: 1,
          content: '我习惯每天喝无糖美式咖啡',
          nowMs: 1_700_000_201_000,
        }),
      ).toBeNull()
      expect(
        bridgeOwnerMemoryToCoreInTx(prepare, {
          qqMemoryId: 22,
          ownerQqId: asQqUserId('10001'),
          ownerEpoch: 1,
          content: '我每天早上喝冷萃黑咖啡',
          nowMs: 1_700_000_202_000,
        }),
      ).toBeNull()

      // 3. Non-existent ID is a pure no-op and does NOT spuriously bump doc_rev or tombstones_rev
      expect(invalidateCoreMemoryByIdInTx(prepare, 'does_not_exist', 1_700_000_300_000)).toBe(false)
      expect(readMetaNumber('doc_rev')).toBe(12)
      expect(readMetaNumber('tombstones_rev')).toBe(2)
    } finally {
      raw.close()
    }
  })

  it('creates idx_qq_chat_messages_scope_dir_id, caches global tombstones per (db, tombstones_rev), and avoids double tombstone scans on owner DM bridge', () => {
    const { raw, readMetaNumber } = createCoreMemoryTestDb(1)
    try {
      // 1. QQ chat service creates idx_qq_chat_messages_scope_dir_id on (scope_key, direction, id DESC)
      const memory = new QqMemoryAdapter(raw)
      const chat = new QqChatService({
        sql: raw,
        memory,
        rateLimiter: new QqOutboundRateLimiter({ minGapMs: 0 }),
        getClient: () => null,
        getBotQq: () => '123456',
        isSilent: () => false,
      })
      void chat
      const idxList = raw.prepare("PRAGMA index_list('qq_chat_messages')").all() as Array<{ name?: string }>
      expect(idxList.some(i => i.name === 'idx_qq_chat_messages_scope_dir_id')).toBe(true)
      const idxCols = raw.prepare("PRAGMA index_xinfo('idx_qq_chat_messages_scope_dir_id')").all() as Array<{
        name?: string
        desc?: number
        key?: number
      }>
      const keyCols = idxCols.filter(c => c.key === 1).map(c => ({ name: c.name, desc: c.desc }))
      expect(keyCols).toEqual([
        { name: 'scope_key', desc: 0 },
        { name: 'direction', desc: 0 },
        { name: 'id', desc: 1 },
      ])

      // 2. WeakMap<SqlDatabaseLike> cache keyed by (db, tombstones_rev) avoids re-scanning memory_tombstones
      const dbLike: SqlDatabaseLike = raw
      const rawPrepare = dbLike.prepare.bind(dbLike)
      let tombstoneTableScans = 0
      const spiedDb: SqlDatabaseLike = {
        exec: (sql) => { dbLike.exec(sql) },
        prepare: (sql) => {
          if (sql.includes('SELECT payload_json FROM memory_tombstones')) tombstoneTableScans += 1
          return rawPrepare(sql)
        },
      }
      const spiedPrepare: SqlPrepareFn = sql => spiedDb.prepare(sql)

      recordCoreTombstonesInTx(
        spiedPrepare,
        [{ id: 'm-1', text: '我对花生严重过敏', scopeKey: 'global', category: 'user_fact' }],
        'test',
        '2026-12-25T00:00:00.000Z',
      )
      expect(readMetaNumber('tombstones_rev')).toBe(1)

      tombstoneTableScans = 0
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对花生严重过敏', spiedDb)).toBe(true)
      expect(tombstoneTableScans).toBe(1)
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对花生严重过敏', spiedDb)).toBe(true)
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我喜欢喝热拿铁', spiedDb)).toBe(false)
      expect(tombstoneTableScans).toBe(1)

      // Bumping tombstones_rev invalidates cache immediately
      recordCoreTombstonesInTx(
        spiedPrepare,
        [{ id: 'm-2', text: '我喜欢喝热拿铁', scopeKey: 'global', category: 'user_fact' }],
        'test2',
        '2026-12-25T00:01:00.000Z',
      )
      expect(readMetaNumber('tombstones_rev')).toBe(2)
      tombstoneTableScans = 0
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我喜欢喝热拿铁', spiedDb)).toBe(true)
      expect(tombstoneTableScans).toBe(1)

      // 3. Owner DM recordScopedMemory + core bridge runs ONLY ONE tombstone check (not two)
      const ownerId = asQqUserId('10001')
      const spiedMemory = new QqMemoryAdapter(spiedDb)
      spiedMemory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
      const principal = resolveQqTurnPrincipal({
        messages: [{
          messageId: 'dm-1',
          senderId: ownerId,
          senderNickname: 'Owner',
          surface: 'qq_dm',
          text: '我住在上海徐汇区',
          isMentionBot: false,
          isReplyToBot: false,
          receivedAtMs: 2_000,
          segments: [],
        }],
        verifiedOwnerQqId: ownerId,
      })

      // Use a fresh uncached db wrapper to verify single scan during recordScopedMemory + bridge
      let freshDbScans = 0
      const freshDb: SqlDatabaseLike = {
        exec: (sql) => { dbLike.exec(sql) },
        prepare: (sql) => {
          if (sql.includes('SELECT payload_json FROM memory_tombstones')) freshDbScans += 1
          return rawPrepare(sql)
        },
      }
      const freshMemory = new QqMemoryAdapter(freshDb)
      const checkSpy = vi.spyOn(freshDb, 'prepare')
      const inserted = freshMemory.recordScopedMemory({
        principal,
        content: '我住在上海徐汇区',
        nowMs: 3_000,
      })
      expect(inserted).toBeGreaterThan(0)
      expect(freshDbScans).toBe(1)
      // Inside writeTx, tombstone checks bypass the rev cache (0 rev reads) and single-scan without double-checking in bridge
      const tombstoneMetaReads = checkSpy.mock.calls.filter(([sql]) => sql.includes("key = 'tombstones_rev'")).length
      expect(tombstoneMetaReads).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('never caches under rev 0 when tombstones_rev is missing/non-integer and never poisons rev cache across rolled-back write transactions', () => {
    const { raw, readMetaNumber } = createCoreMemoryTestDb(1)
    try {
      const dbLike: SqlDatabaseLike = raw
      const rawPrepare = dbLike.prepare.bind(dbLike)
      let scans = 0
      const spiedDb: SqlDatabaseLike = {
        get isTransaction() {
          return raw.isTransaction
        },
        exec: (sql) => { dbLike.exec(sql) },
        prepare: (sql) => {
          if (sql.includes('SELECT payload_json FROM memory_tombstones')) scans += 1
          return rawPrepare(sql)
        },
      }
      const spiedPrepare: SqlPrepareFn = sql => spiedDb.prepare(sql)

      // 1. Missing tombstones_rev row MUST return -1 and NEVER populate cache under rev: 0
      expect(raw.prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get()).toBeUndefined()
      scans = 0
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对猕猴桃严重过敏', spiedDb)).toBe(false)
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对猕猴桃严重过敏', spiedDb)).toBe(false)
      expect(scans).toBe(2)

      // External write into memory_tombstones while tombstones_rev is still absent is seen immediately
      raw.exec('BEGIN IMMEDIATE')
      recordCoreTombstonesInTx(
        spiedPrepare,
        [{ id: 'm-missing-rev', text: '我对猕猴桃严重过敏', scopeKey: 'global', category: 'user_fact' }],
        'seed',
        '2026-12-25T00:00:00.000Z',
      )
      raw.prepare("DELETE FROM memory_meta WHERE key = 'tombstones_rev'").run()
      raw.exec('COMMIT')
      expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对猕猴桃严重过敏', spiedDb)).toBe(true)

      // 2. Non-integer / blank tombstones_rev rows also return -1 and bypass cache
      for (const badRev of ['not-a-number', '', '1.5', '-2']) {
        raw.prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('tombstones_rev', ?)").run(badRev)
        scans = 0
        expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对猕猴桃严重过敏', spiedDb)).toBe(true)
        expect(isTombstonedInCoreDbInTx(spiedPrepare, '我对猕猴桃严重过敏', spiedDb)).toBe(true)
        expect(scans).toBe(2)
      }

      // 3. Rolled-back raw DatabaseSync write tx at rev: 6 MUST NOT poison a subsequent committed tx at rev: 6
      raw.prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('tombstones_rev', '5')").run()
      expect(isTombstonedInCoreDbInTx(rawPrepare, '任意未遗忘内容', raw)).toBe(false)

      raw.exec('BEGIN IMMEDIATE')
      recordCoreTombstonesInTx(
        rawPrepare,
        [{ id: 'm-rollback-x', text: '我对奇异果严重过敏', scopeKey: 'global', category: 'user_fact' }],
        'tx1_will_rollback',
        '2026-12-25T00:05:00.000Z',
      )
      expect(readMetaNumber('tombstones_rev')).toBe(6)
      // Reading inside active write tx sees uncommitted tombstone X without caching rev: 6
      expect(isTombstonedInCoreDbInTx(rawPrepare, '我对奇异果严重过敏', raw)).toBe(true)
      raw.exec('ROLLBACK')
      expect(readMetaNumber('tombstones_rev')).toBe(5)
      expect(isTombstonedInCoreDbInTx(rawPrepare, '我对奇异果严重过敏', raw)).toBe(false)

      // Later commit writes a DIFFERENT tombstone Y at the exact same rev: 6
      raw.exec('BEGIN IMMEDIATE')
      recordCoreTombstonesInTx(
        rawPrepare,
        [{ id: 'm-commit-y', text: '我对腰果严重过敏', scopeKey: 'global', category: 'user_fact' }],
        'tx2_committed',
        '2026-12-25T00:06:00.000Z',
      )
      raw.exec('COMMIT')
      expect(readMetaNumber('tombstones_rev')).toBe(6)
      expect(isTombstonedInCoreDbInTx(rawPrepare, '我对奇异果严重过敏', raw)).toBe(false)
      expect(isTombstonedInCoreDbInTx(rawPrepare, '我对腰果严重过敏', raw)).toBe(true)

      // 4. Same rollback safety through resolveSqlRunner(wrapperWithoutIsTransaction).writeTx at rev: 7
      const wrappedNoFlagDb: SqlDatabaseLike = {
        exec: (sql) => { dbLike.exec(sql) },
        prepare: sql => rawPrepare(sql),
      }
      const runner = resolveSqlRunner(wrappedNoFlagDb)
      expect(runner.read((prep, db) => isTombstonedInCoreDbInTx(prep, '我对腰果严重过敏', db), false)).toBe(true)

      expect(() => {
        runner.writeTx((prep, db) => {
          recordCoreTombstonesInTx(
            prep,
            [{ id: 'm-runner-rollback', text: '我对榛子严重过敏', scopeKey: 'global', category: 'user_fact' }],
            'runner_rollback',
            '2026-12-25T00:07:00.000Z',
          )
          expect(isTombstonedInCoreDbInTx(prep, '我对榛子严重过敏', db)).toBe(true)
          throw new Error('force_tx_rollback')
        })
      }).toThrow('force_tx_rollback')
      expect(readMetaNumber('tombstones_rev')).toBe(6)

      runner.writeTx((prep) => {
        recordCoreTombstonesInTx(
          prep,
          [{ id: 'm-runner-commit', text: '我对杏仁严重过敏', scopeKey: 'global', category: 'user_fact' }],
          'runner_commit',
          '2026-12-25T00:08:00.000Z',
        )
      })
      expect(readMetaNumber('tombstones_rev')).toBe(7)
      expect(runner.read((prep, db) => isTombstonedInCoreDbInTx(prep, '我对榛子严重过敏', db), false)).toBe(false)
      expect(runner.read((prep, db) => isTombstonedInCoreDbInTx(prep, '我对杏仁严重过敏', db), false)).toBe(true)
    } finally {
      raw.close()
    }
  })

  it('prioritizes pinned and high-importance memories ahead of >200 newer rows in queryCoreOwnerMemories (both direct columns and memory_preferences)', () => {
    // 1. Direct pinned + importance columns on memories table
    const directDb = new DatabaseSync(':memory:')
    try {
      directDb.exec(`
        CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE memories (
          id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
          scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
          valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0, importance INTEGER NOT NULL DEFAULT 0
        );
      `)
      const ins = directDb.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json, pinned, importance)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      )
      ins.run('mem_allergy', '我对海鲜严重过敏不能吃虾蟹', 1, '2025-01-01T00:00:00.000Z', '{"id":"mem_allergy"}', 1, 95)
      ins.run('mem_high_imp', '我有乳糖不耐受只喝燕麦奶', 2, '2025-01-02T00:00:00.000Z', '{"id":"mem_high_imp"}', 0, 90)
      for (let i = 0; i < 230; i += 1) {
        const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString()
        ins.run(`mem_fill_${i}`, `今天天气不错第${i}条闲聊记录`, i + 3, ts, `{"id":"mem_fill_${i}"}`, 0, 10)
      }
      const prep: SqlPrepareFn = sql => (directDb as SqlDatabaseLike).prepare(sql)
      const hits = queryCoreOwnerMemories(prep, { query: '今晚聚餐吃什么', limit: 5, nowMs: Date.UTC(2026, 11, 1) })
      expect(hits.map(h => h.id)).toContain('mem_allergy')
      expect(hits.map(h => h.id)).toContain('mem_high_imp')
      expect(hits[0]?.id).toBe('mem_allergy')
    } finally {
      directDb.close()
    }

    // 2. Standard avenlo-core.sqlite schema with memory_preferences table
    const prefsDb = new DatabaseSync(':memory:')
    try {
      prefsDb.exec(`
        CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE memories (
          id TEXT PRIMARY KEY, status TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL,
          scope_kind TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, serial_no INTEGER,
          valid_from TEXT, valid_to TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        CREATE TABLE memory_preferences (
          fact_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
        );
      `)
      const insMem = prefsDb.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      insMem.run('mem_pinned_pref', '对青霉素过敏就医必须提前告知', 1, '2025-01-01T00:00:00.000Z', JSON.stringify({ id: 'mem_pinned_pref', factId: 'fact_penicillin' }))
      prefsDb.prepare('INSERT INTO memory_preferences (fact_id, updated_at, payload_json) VALUES (?, ?, ?)')
        .run('fact_penicillin', '2025-01-01T00:00:00.000Z', JSON.stringify({ factId: 'fact_penicillin', pinned: true, importance: 98 }))
      for (let i = 0; i < 230; i += 1) {
        const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString()
        insMem.run(`mem_recent_${i}`, `普通日常流水账${i}`, i + 2, ts, JSON.stringify({ id: `mem_recent_${i}` }))
      }
      const prep: SqlPrepareFn = sql => (prefsDb as SqlDatabaseLike).prepare(sql)
      const hits = queryCoreOwnerMemories(prep, { query: '感冒了去医院', limit: 5, nowMs: Date.UTC(2026, 11, 1) })
      expect(hits[0]?.id).toBe('mem_pinned_pref')
    } finally {
      prefsDb.close()
    }
  })

  it('builds dynamic mood-, sleep-, and owner-address-aware poke replies without leaking owner addresses to social scopes', () => {
    const baseLive: CompanionLiveContext = {
      name: '小满',
      description: '温柔搭子',
      styleSummary: '',
      moodLabel: '元气满满',
      vitalsHint: '',
      ambientActivity: '在书桌看书',
      ambientLocation: '书房',
      growthTraits: [],
      duePromises: [],
      ownerAddresses: ['阿明', '阿明哥'],
      ownerAddressEntries: [
        { name: '阿明', scene: 'default' },
        { name: '阿明哥', scene: 'late_night' },
      ],
    }

    const dayMs = new Date(2026, 5, 1, 14, 0, 0, 0).getTime()
    const nightMs = new Date(2026, 5, 1, 23, 40, 0, 0).getTime()

    // Owner daytime happy mood -> uses daytime owner address & upbeat wording
    const happyOwner = buildPokeReply({ isOwner: true, companionContext: baseLive, nowMs: dayMs, counter: 0 })
    expect(happyOwner.startsWith('阿明，')).toBe(true)

    // Owner late night -> switches to late_night address & sleepy wording
    const nightOwner = buildPokeReply({ isOwner: true, companionContext: baseLive, nowMs: nightMs, counter: 0 })
    expect(nightOwner.startsWith('阿明哥，')).toBe(true)
    expect(nightOwner).toMatch(/晚|睡|醒|熬夜/u)

    // Daytime resting nap -> reacts to resting state
    const napOwner = buildPokeReply({
      isOwner: true,
      companionContext: { ...baseLive, ambientResting: 'nap', ambientActivity: '午睡小憩' },
      nowMs: dayMs,
      counter: 0,
    })
    expect(napOwner).toMatch(/眯|盹|休息/u)

    // Tired vs grumpy moods yield distinct emotional tones
    const tiredReply = buildPokeReply({
      isOwner: false,
      companionContext: { ...baseLive, moodLabel: '有点累困倦' },
      nowMs: dayMs,
      counter: 0,
    })
    const grumpyReply = buildPokeReply({
      isOwner: false,
      companionContext: { ...baseLive, moodLabel: '小郁闷有点烦' },
      nowMs: dayMs,
      counter: 0,
    })
    expect(tiredReply).not.toBe(grumpyReply)
    // Social privacy wall: NEVER leaks owner addresses to non-owners
    expect(tiredReply).not.toContain('阿明')
    expect(grumpyReply).not.toContain('阿明')
    const socialNight = buildPokeReply({ isOwner: false, companionContext: baseLive, nowMs: nightMs, counter: 0 })
    expect(socialNight).not.toContain('阿明')
    expect(socialNight).toMatch(/晚|睡|醒|熬夜/u)
  })
})
