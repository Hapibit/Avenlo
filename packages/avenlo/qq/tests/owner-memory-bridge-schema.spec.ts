import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  bridgeOwnerMemoryToCoreInTx,
  QQ_CORE_MEMORY_BRIDGE_DDL,
} from '../src/owner-memory-bridge.ts'
import { createQqMemoryCurator } from '../src/qq-memory-curator.ts'
import {
  asQqUserId,
  QqChatService,
  QqMemoryAdapter,
  QqOutboundRateLimiter,
  type SqlDatabaseLike,
  type SqlPrepareFn,
} from '../src/runtime.ts'

function createUnifiedCoreMemoryDb(options?: { readonly includeFactId?: boolean }): {
  readonly raw: DatabaseSync
  readonly prepare: SqlPrepareFn
} {
  const includeFactId = options?.includeFactId !== false
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO memory_meta (key, value) VALUES ('doc_rev', '1');
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      ${includeFactId ? 'fact_id TEXT,' : ''}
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
    ${includeFactId ? 'CREATE INDEX IF NOT EXISTS idx_memories_fact_id ON memories(fact_id);' : ''}
    ${QQ_CORE_MEMORY_BRIDGE_DDL}
  `)
  const dbLike: SqlDatabaseLike = raw
  return { raw, prepare: sql => dbLike.prepare(sql) }
}

describe('owner-memory-bridge unified storage schema & deduplication', () => {
  it('classifies durable owner constraint, identity, preference, and shared experience rows and populates fact_id', () => {
    const { raw, prepare } = createUnifiedCoreMemoryDb({ includeFactId: true })
    try {
      const ownerId = asQqUserId('10001')

      // 1. Constraint fact (allergy)
      const allergyId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 1,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我对花生严重过敏',
        nowMs: 1_700_000_001_000,
      })
      expect(allergyId).toBe('qq-owner:e1:1')
      const allergyRow = raw.prepare(
        'SELECT id, fact_id, category, kind, scope_kind, payload_json FROM memories WHERE id = ?',
      ).get(allergyId) as {
        id: string
        fact_id: string | null
        category: string
        kind: string
        scope_kind: string
        payload_json: string
      }
      expect(allergyRow.fact_id).toBe('qq-owner:e1:1')
      expect(allergyRow.category).toBe('user_fact')
      expect(allergyRow.kind).toBe('profile')
      expect(allergyRow.scope_kind).toBe('global')
      expect(JSON.parse(allergyRow.payload_json)).toMatchObject({
        id: 'qq-owner:e1:1',
        factId: 'qq-owner:e1:1',
        category: 'user_fact',
        kind: 'profile',
        tier: 'long_term',
        reusableKind: 'constraint',
        status: 'active',
      })

      // 2. Identity fact (residence move)
      const residenceId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 2,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我现在搬到深圳了',
        nowMs: 1_700_000_002_000,
      })
      expect(residenceId).toBe('qq-owner:e1:2')
      const residenceRow = raw.prepare(
        'SELECT fact_id, category, kind, payload_json FROM memories WHERE id = ?',
      ).get(residenceId) as {
        fact_id: string | null
        category: string
        kind: string
        payload_json: string
      }
      expect(residenceRow.fact_id).toBe('qq-owner:e1:2')
      expect(residenceRow.category).toBe('user_fact')
      expect(residenceRow.kind).toBe('profile')
      expect(JSON.parse(residenceRow.payload_json)).toMatchObject({
        category: 'user_fact',
        kind: 'profile',
        tier: 'long_term',
        reusableKind: 'identity',
      })

      // 3. Preference fact
      const prefId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 3,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我喜欢喝冰美式不加糖',
        nowMs: 1_700_000_003_000,
      })
      expect(prefId).toBe('qq-owner:e1:3')
      const prefRow = raw.prepare('SELECT fact_id, category, kind, payload_json FROM memories WHERE id = ?').get(prefId) as {
        fact_id: string | null
        category: string
        kind: string
        payload_json: string
      }
      expect(prefRow.fact_id).toBe('qq-owner:e1:3')
      expect(prefRow.category).toBe('user_fact')
      expect(prefRow.kind).toBe('profile')
      expect(JSON.parse(prefRow.payload_json)).toMatchObject({
        category: 'user_fact',
        tier: 'long_term',
        reusableKind: 'preference',
      })

      // 4. Durable promise & transient event remain shared_experience with matching tier/kind
      const promiseId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 4,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '答应周末一起去看电影',
        nowMs: 1_700_000_004_000,
      })
      const promiseRow = raw.prepare('SELECT category, kind, payload_json FROM memories WHERE id = ?').get(promiseId) as {
        category: string
        kind: string
        payload_json: string
      }
      expect(promiseRow.category).toBe('shared_experience')
      expect(promiseRow.kind).toBe('promise')
      expect(JSON.parse(promiseRow.payload_json)).toMatchObject({
        category: 'shared_experience',
        kind: 'promise',
        tier: 'long_term',
      })

      const transientId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 5,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '今天早上准备去浦东机场',
        nowMs: 1_700_000_005_000,
      })
      const transientRow = raw.prepare('SELECT category, kind, payload_json FROM memories WHERE id = ?').get(transientId) as {
        category: string
        kind: string
        payload_json: string
      }
      expect(transientRow.category).toBe('shared_experience')
      expect(transientRow.kind).toBe('life')
      expect(JSON.parse(transientRow.payload_json)).toMatchObject({
        category: 'shared_experience',
        kind: 'life',
        tier: 'short_term',
      })
    } finally {
      raw.close()
    }
  })

  it('remains compatible with minimal memories tables lacking fact_id column', () => {
    const { raw, prepare } = createUnifiedCoreMemoryDb({ includeFactId: false })
    try {
      const id = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 9,
        ownerQqId: asQqUserId('10001'),
        ownerEpoch: 1,
        content: '我对花生严重过敏',
        nowMs: 1_700_000_009_000,
      })
      expect(id).toBe('qq-owner:e1:9')
      const row = raw.prepare('SELECT category, kind, payload_json FROM memories WHERE id = ?').get(id) as {
        category: string
        kind: string
        payload_json: string
      }
      expect(row.category).toBe('user_fact')
      expect(row.kind).toBe('profile')
      expect(JSON.parse(row.payload_json)).toMatchObject({
        tier: 'long_term',
        reusableKind: 'constraint',
      })
    } finally {
      raw.close()
    }
  })

  it('deduplicates against an existing active Desktop memory without inserting a duplicate row', () => {
    const { raw, prepare } = createUnifiedCoreMemoryDb({ includeFactId: true })
    try {
      const deskIso = '2023-11-01T00:00:00.000Z'
      raw.prepare(
        `INSERT INTO memories (id, fact_id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, ?, 'active', 'user_fact', 'profile', 'global', NULL, ?, 1, ?, NULL, ?, ?)`,
      ).run(
        'desk_mem_allergy',
        'desk_fact_allergy',
        '我对花生过敏',
        deskIso,
        deskIso,
        JSON.stringify({
          id: 'desk_mem_allergy',
          factId: 'desk_fact_allergy',
          category: 'user_fact',
          kind: 'profile',
          tier: 'long_term',
          reusableKind: 'constraint',
          status: 'active',
          useCount: 2,
          lastUsedAt: deskIso,
        }),
      )

      const returnedId = bridgeOwnerMemoryToCoreInTx(prepare, {
        qqMemoryId: 42,
        ownerQqId: asQqUserId('10001'),
        ownerEpoch: 1,
        content: 'Owner: 我对花生过敏！',
        nowMs: 1_700_000_042_000,
      })

      expect(returnedId).toBe('desk_mem_allergy')
      const allRows = raw.prepare('SELECT id, text, payload_json FROM memories').all() as Array<{
        id: string
        text: string
        payload_json: string
      }>
      expect(allRows).toHaveLength(1)
      expect(allRows[0]?.id).toBe('desk_mem_allergy')
      expect(JSON.parse(allRows[0]?.payload_json ?? '{}')).toMatchObject({ useCount: 3 })
      // Desktop-owned row is never attached to qq_core_memory_bridge so QQ owner rebind cannot wipe it
      expect(raw.prepare('SELECT COUNT(1) AS cnt FROM qq_core_memory_bridge').get()).toEqual({ cnt: 0 })
    } finally {
      raw.close()
    }
  })

  it('skips duplicating existing active Desktop memories during QQ memory curation (extractQqMemoriesNow)', async () => {
    const { raw } = createUnifiedCoreMemoryDb({ includeFactId: true })
    try {
      const ownerId = asQqUserId('10001')
      const memory = new QqMemoryAdapter(raw)
      memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
      const chat = new QqChatService({
        sql: raw,
        memory,
        rateLimiter: new QqOutboundRateLimiter({ minGapMs: 0 }),
        getClient: () => null,
        getBotQq: () => '123456',
        isSilent: () => false,
      })

      const deskIso = '1970-01-01T00:00:01.000Z'
      raw.prepare(
        `INSERT INTO memories (id, fact_id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, ?, 'active', 'user_fact', 'profile', 'global', NULL, ?, 1, ?, NULL, ?, ?)`,
      ).run(
        'desk_peanut',
        'desk_peanut',
        '用户对花生过敏',
        deskIso,
        deskIso,
        JSON.stringify({ id: 'desk_peanut', factId: 'desk_peanut', status: 'active' }),
      )

      chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'in',
        senderId: ownerId,
        senderName: 'Owner',
        text: '我对花生过敏，而且我现在搬到深圳了',
        createdAt: 2_000,
      })

      const curator = createQqMemoryCurator({
        sql: raw,
        memory,
        chat,
        getLlm: () => ({
          async generate() {
            return { text: JSON.stringify(['我对花生过敏', '我现在搬到深圳了']) }
          },
        }),
        getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
        nowMs: () => 3_000,
      })

      const res = await curator.extractQqMemoriesNow({ scopeKey: 'owner_main' })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.value.extracted).toBe(1)
        expect(res.value.items.map(i => i.content)).toEqual(['我现在搬到深圳了'])
      }

      const memRows = raw.prepare('SELECT id, text, category, fact_id FROM memories ORDER BY id ASC').all() as Array<{
        id: string
        text: string
        category: string
        fact_id: string | null
      }>
      expect(memRows).toHaveLength(2)
      expect(memRows.some(r => r.id === 'desk_peanut')).toBe(true)
      const szRow = memRows.find(r => r.text === '我现在搬到深圳了')
      expect(szRow?.category).toBe('user_fact')
      expect(szRow?.fact_id).toBeTruthy()
      curator.dispose()
    } finally {
      raw.close()
    }
  })
})
