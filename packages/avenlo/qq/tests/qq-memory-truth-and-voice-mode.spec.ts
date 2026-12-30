import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  applyVoiceReplyModePolicy,
  asQqUserId,
  buildQqStaticSystemPrompt,
  clampOwnerMemoryText,
  createAvenloQqRuntime,
  createQqTurnPipeline,
  invalidateCoreMemoryByIdInTx,
  isLowSignalOwnerChitchat,
  parseOutboundReply,
  QqChatService,
  QqConfigStore,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  queryCoreOwnerMemories,
  readDesktopOwnerMemories,
  resolveOwnerCoreMemoriesForTurn,
  resolveQqTurnPrincipal,
  SUPPLIED_QQ_CAPABILITIES,
  type AvenloCoreDbPort,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type QqVoiceReplyMode,
  type SqlDatabaseLike,
  type SqlPrepareFn,
} from '../src/runtime.ts'
import { isTombstonedInCoreDbInTx } from '../src/memory-tombstone-guard.ts'
import { bridgeOwnerMemoryToCoreInTx } from '../src/owner-memory-bridge.ts'
import { createQqMemoryCurator } from '../src/qq-memory-curator.ts'
import { splitSpeakableReply } from '../src/voice-dsp.ts'

function createStubOneBotClient(overrides: {
  readonly sendPrivateMsg?: QqOneBotClient['sendPrivateMsg']
  readonly sendGroupMsg?: QqOneBotClient['sendGroupMsg']
} = {}): QqOneBotClient {
  return new (class extends QqOneBotClient {
    override get status(): 'connected' {
      return 'connected'
    }
    override async sendPrivateMsg(
      userId: string,
      message: readonly Record<string, unknown>[],
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['sendPrivateMsg']> {
      return overrides.sendPrivateMsg ? overrides.sendPrivateMsg(userId, message, signal) : {}
    }
    override async sendGroupMsg(
      groupId: string,
      message: readonly Record<string, unknown>[],
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['sendGroupMsg']> {
      return overrides.sendGroupMsg ? overrides.sendGroupMsg(groupId, message, signal) : {}
    }
    override async getMessage(): ReturnType<QqOneBotClient['getMessage']> {
      return null
    }
    override async setInputStatus(): ReturnType<QqOneBotClient['setInputStatus']> {
      // noop
    }
  })({ wsUrl: 'ws://127.0.0.1:0', selfQqId: '123456' })
}

function initCoreMemoryAndTombstoneTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT OR IGNORE INTO memory_meta (key, value) VALUES ('doc_rev', '1');
    CREATE TABLE IF NOT EXISTS memories (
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
    CREATE TABLE IF NOT EXISTS memory_tombstones (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `)
}

function wrapCoreDbPortWithDetailSpy(raw: DatabaseSync): {
  readonly port: AvenloCoreDbPort
  readonly domainEvents: Array<{ readonly domain: string; readonly detail?: Record<string, unknown> | undefined }>
} {
  const domainEvents: Array<{ readonly domain: string; readonly detail?: Record<string, unknown> | undefined }> = []
  const dbLike: SqlDatabaseLike = raw
  const prepare: SqlPrepareFn = sql => dbLike.prepare(sql)
  const port: AvenloCoreDbPort = {
    withRead(fn) { return fn(dbLike, prepare) },
    withImmediateTx(fn) {
      raw.exec('BEGIN IMMEDIATE')
      try {
        const res = fn(dbLike, prepare)
        raw.exec('COMMIT')
        return res
      } catch (err) {
        raw.exec('ROLLBACK')
        throw err
      }
    },
    notifyDomainChanged(domain, detail) {
      domainEvents.push({ domain, ...(detail !== undefined ? { detail } : {}) })
    },
  }
  return { port, domainEvents }
}

function makeOwnerPrincipal(ownerId: ReturnType<typeof asQqUserId>) {
  return resolveQqTurnPrincipal({
    messages: [{
      messageId: 'seed_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: 'init',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 1_000,
      segments: [],
    }],
    verifiedOwnerQqId: ownerId,
  })
}

describe('A.1 & A.2: QQ owner memory single-source-of-truth & cascading tombstone guard', () => {
  it('treats memories as single source of truth on desktop forget/edit and prunes stale bridges so ghosts never resurrect', async () => {
    const raw = new DatabaseSync(':memory:')
    initCoreMemoryAndTombstoneTables(raw)
    const { port } = wrapCoreDbPortWithDetailSpy(raw)
    const ownerId = asQqUserId('10001')

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: port },
      { botQqId: '123456', ownerQqId: ownerId },
      { nowMs: () => 5_000_000 },
    )
    const principal = makeOwnerPrincipal(ownerId)

    const memA = rt.memory.recordScopedMemory({
      principal,
      content: '我不吃香菜',
      nowMs: 5_000_001,
    })
    const memB = rt.memory.recordScopedMemory({
      principal,
      content: '我住在上海静安区',
      nowMs: 5_000_002,
    })

    // 1. Desktop edits active memB text -> both recallForPrincipal and listQqMemories immediately show cm.text
    raw.prepare("UPDATE memories SET text = '我搬到了杭州西湖区' WHERE id = ?").run(`qq-owner:e1:${memB}`)
    const recalledAfterEdit = rt.memory.recallForPrincipal(principal, 10)
    const editedRecall = recalledAfterEdit.find(r => r.id === memB)
    expect(editedRecall?.content).toBe('我搬到了杭州西湖区')
    expect(editedRecall?.bridgedCoreId).toBe(`qq-owner:e1:${memB}`)

    const listSearchEdited = await rt.remote.listQqMemories({ scopeKey: 'owner_main', query: '杭州西湖区' })
    expect(listSearchEdited.ok).toBe(true)
    if (listSearchEdited.ok) {
      expect(listSearchEdited.value.map(item => item.id)).toEqual([memB])
      expect(listSearchEdited.value[0]?.content).toBe('我搬到了杭州西湖区')
    }

    // 2. Desktop forgets memA (status = 'deleted') -> never recalled, never listed, stale bridge & scoped row pruned
    raw.prepare("UPDATE memories SET status = 'deleted' WHERE id = ?").run(`qq-owner:e1:${memA}`)
    expect(rt.memory.recallForPrincipal(principal, 10).some(r => r.id === memA || r.content.includes('香菜'))).toBe(false)
    // Verify second read still cannot resurrect memA after stale-bridge cleanup
    expect(rt.memory.recallForPrincipal(principal, 10).some(r => r.id === memA || r.content.includes('香菜'))).toBe(false)
    expect(raw.prepare('SELECT 1 FROM qq_core_memory_bridge WHERE qq_memory_id = ?').get(memA)).toBeUndefined()
    expect(raw.prepare('SELECT 1 FROM qq_scoped_memories WHERE id = ?').get(memA)).toBeUndefined()

    const listAfterForget = await rt.remote.listQqMemories({ scopeKey: 'owner_main' })
    expect(listAfterForget.ok && listAfterForget.value.some(item => item.content.includes('香菜'))).toBe(false)

    // 3. Desktop physically deletes memB row -> recentCommuteOwnerDmSince & listQqMemories drop it immediately
    raw.prepare('DELETE FROM memories WHERE id = ?').run(`qq-owner:e1:${memB}`)
    expect(rt.memory.recentCommuteOwnerDmSince(0).some(r => r.id === memB)).toBe(false)
    const listAfterHardDelete = await rt.remote.listQqMemories({ scopeKey: 'owner_main' })
    expect(listAfterHardDelete.ok && listAfterHardDelete.value).toEqual([])

    await rt.dispose()
    raw.close()
  })

  it('follows supersededBy chains (up to 10 hops + cycle guard), writes zero-plaintext tombstones, emits forget detail, and blocks resurrection', async () => {
    const raw = new DatabaseSync(':memory:')
    initCoreMemoryAndTombstoneTables(raw)
    const { port, domainEvents } = wrapCoreDbPortWithDetailSpy(raw)
    const ownerId = asQqUserId('10001')

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: port },
      { botQqId: '123456', ownerQqId: ownerId },
      { nowMs: () => 6_000_000 },
    )
    const principal = makeOwnerPrincipal(ownerId)

    const qqMemId = rt.memory.recordScopedMemory({
      principal,
      content: '我对花生严重过敏',
      nowMs: 6_000_001,
    })
    const origCoreId = `qq-owner:e1:${qqMemId}`
    const nowIso = new Date(6_000_010).toISOString()

    // Desktop supersedes origCoreId -> v2 -> v3 (active)
    raw.prepare("UPDATE memories SET status = 'superseded', payload_json = ? WHERE id = ?").run(
      JSON.stringify({ id: origCoreId, status: 'superseded', supersededBy: 'desk_v2', text: '我对花生严重过敏' }),
      origCoreId,
    )
    raw.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
       VALUES (?, 'superseded', 'user_fact', 'profile', 'global', NULL, ?, 2, ?, ?, ?, ?)`,
    ).run(
      'desk_v2',
      '我对花生和腰果过敏',
      nowIso,
      nowIso,
      nowIso,
      JSON.stringify({ id: 'desk_v2', status: 'superseded', supersededBy: 'desk_v3' }),
    )
    raw.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
       VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, 3, ?, NULL, ?, ?)`,
    ).run(
      'desk_v3',
      '我对所有坚果类食物过敏',
      nowIso,
      nowIso,
      JSON.stringify({ id: 'desk_v3', status: 'active' }),
    )

    domainEvents.length = 0
    const delRes = await rt.remote.deleteQqMemory({ id: qqMemId })
    expect(delRes).toEqual({ ok: true, value: { deleted: true } })

    // 1. Final active successor desk_v3 is invalidated
    const v3Row = raw.prepare('SELECT status, valid_to, payload_json FROM memories WHERE id = ?').get('desk_v3') as {
      status: string
      valid_to: string | null
      payload_json: string
    }
    expect(v3Row.status).toBe('invalidated')
    expect(v3Row.valid_to).toBeTruthy()
    expect((JSON.parse(v3Row.payload_json) as { status?: string }).status).toBe('invalidated')

    // 2. Domain event includes { kind: 'forget' }
    expect(domainEvents.some(e => e.domain === 'memory' && e.detail?.kind === 'forget')).toBe(true)

    // 3. Zero-plaintext tombstones written & tombstones_rev bumped
    const tombRows = raw.prepare('SELECT id, memory_id, scope_key, category, payload_json FROM memory_tombstones').all() as Array<{
      id: string
      memory_id: string
      scope_key: string
      category: string
      payload_json: string
    }>
    expect(tombRows.length).toBeGreaterThanOrEqual(2)
    for (const row of tombRows) {
      expect(row.payload_json).not.toContain('花生')
      expect(row.payload_json).not.toContain('坚果')
      expect(row.payload_json).not.toContain('过敏')
      const parsed = JSON.parse(row.payload_json) as { contentHash: string; shingleDigests: string[] }
      expect(parsed.contentHash).toMatch(/^[a-f0-9]{64}$/u)
      expect(parsed.shingleDigests.length).toBeGreaterThan(0)
      expect(parsed.shingleDigests.every(d => /^[a-f0-9]{16}$/u.test(d))).toBe(true)
    }
    const tombRev = Number(
      (raw.prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get() as { value?: string } | undefined)?.value ?? '0',
    )
    expect(tombRev).toBeGreaterThanOrEqual(1)

    // 4. bridgeOwnerMemoryToCoreInTx refuses to resurrect forgotten facts (exact, speaker-prefixed, and shingle-matched)
    const dbLike: SqlDatabaseLike = raw
    const prep: SqlPrepareFn = sql => dbLike.prepare(sql)
    expect(
      bridgeOwnerMemoryToCoreInTx(prep, {
        qqMemoryId: 501,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我对花生严重过敏',
        nowMs: 6_001_000,
      }),
    ).toBeNull()
    expect(
      bridgeOwnerMemoryToCoreInTx(prep, {
        qqMemoryId: 502,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: 'Owner: 我对所有坚果类食物过敏',
        nowMs: 6_001_001,
      }),
    ).toBeNull()
    expect(
      bridgeOwnerMemoryToCoreInTx(prep, {
        qqMemoryId: 503,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我对花生严重过敏不能吃',
        nowMs: 6_001_002,
      }),
    ).toBeNull()
    // Unrelated new fact still bridges normally
    expect(
      bridgeOwnerMemoryToCoreInTx(prep, {
        qqMemoryId: 504,
        ownerQqId: ownerId,
        ownerEpoch: 1,
        content: '我用Mac写代码',
        nowMs: 6_001_003,
      }),
    ).toBe('qq-owner:e1:504')

    // 5. Cycle guard in supersededBy chain terminates cleanly without infinite loop
    raw.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
       VALUES ('cyc_a', 'superseded', 'user_fact', 'profile', 'global', NULL, 'A', 4, ?, ?, ?, ?)`,
    ).run(nowIso, nowIso, nowIso, JSON.stringify({ id: 'cyc_a', status: 'superseded', supersededBy: 'cyc_b' }))
    raw.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
       VALUES ('cyc_b', 'superseded', 'user_fact', 'profile', 'global', NULL, 'B', 5, ?, ?, ?, ?)`,
    ).run(nowIso, nowIso, nowIso, JSON.stringify({ id: 'cyc_b', status: 'superseded', supersededBy: 'cyc_a' }))
    expect(invalidateCoreMemoryByIdInTx(prep, 'cyc_a', 6_002_000)).toBe(false)

    await rt.dispose()
    raw.close()
  })
})

describe('A.3 & A.4: Chitchat flood prevention, concise facts, pre-LIMIT dedup, per-message taint, and initialOwnerQq', () => {
  it('bridges concise personal facts, blocks >=10-char chitchat flood, preserves curated facts, and prevents desktop memory starvation', async () => {
    for (const fact of ['我家养了只猫', '我不吃香菜', '我用Mac', '我对花生过敏', '我住上海']) {
      expect(isLowSignalOwnerChitchat(fact)).toBe(false)
      expect(isLowSignalOwnerChitchat(`Owner: ${fact}`)).toBe(false)
    }
    for (const banter of [
      '今天下班路上堵车堵了好久真是太无聊了',
      '外面突然下起了好大的雨不知道什么时候停',
      '刚才那个段子真的太好笑了哈哈哈哈哈哈',
    ]) {
      expect(isLowSignalOwnerChitchat(banter)).toBe(true)
      expect(isLowSignalOwnerChitchat(`Owner: ${banter}`)).toBe(true)
    }

    const raw = new DatabaseSync(':memory:')
    initCoreMemoryAndTombstoneTables(raw)
    const memory = new QqMemoryAdapter(raw)
    const stickers = new QqStickerVault(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const principal = makeOwnerPrincipal(ownerId)

    // 1. Seed 3 real desktop memories BEFORE 220 newer qq-owner:* rows -> SQLite fallback must NOT starve desktop rows!
    for (let i = 1; i <= 3; i += 1) {
      const iso = new Date(2_000 + i * 100).toISOString()
      raw.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, ?, NULL, ?, ?)`,
      ).run(`desk_old_${i}`, `桌面核心记忆_${i}：项目架构规范`, i, iso, iso, JSON.stringify({ category: 'user_fact' }))
    }
    raw.exec('BEGIN IMMEDIATE')
    for (let i = 1; i <= 220; i += 1) {
      const iso = new Date(10_000 + i * 100).toISOString()
      raw.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'shared_experience', 'life', 'global', NULL, ?, ?, ?, NULL, ?, ?)`,
      ).run(`qq-owner:e1:${1000 + i}`, `QQ水聊_${i}`, 100 + i, iso, iso, JSON.stringify({ category: 'shared_experience' }))
    }
    raw.exec('COMMIT')

    const dbLike: SqlDatabaseLike = raw
    const prep: SqlPrepareFn = sql => dbLike.prepare(sql)
    const nonStarved = queryCoreOwnerMemories(prep, {
      query: '项目架构规范',
      limit: 6,
      nowMs: 50_000,
      excludeQqBridged: true,
    })
    expect(nonStarved.map(h => h.id).sort()).toEqual(['desk_old_1', 'desk_old_2', 'desk_old_3'])

    // 2. readDesktopOwnerMemories passes { excludeQqBridged: true } while remaining compatible with 2-arg mocks
    const recallSpy = vi.fn(
      (_query: string, _limit?: number, _opts?: { readonly excludeQqBridged?: boolean | undefined }) => [
        { id: 'desk_live_1', category: 'user_fact', text: '桌面实时记忆：周四打网球' },
      ],
    )
    const liveHits = readDesktopOwnerMemories({ recallOwnerGlobal: recallSpy }, '网球', 6)
    expect(recallSpy).toHaveBeenCalledWith('网球', 6, { excludeQqBridged: true })
    expect(liveHits).toHaveLength(1)

    // 3. Unified truncation + bridgedCoreId & prefix double deduplication prevent duplicate injection of long messages
    const longFact = `我喜欢在周末整理技术笔记：${'深度复盘分布式系统与记忆架构设计要点，'.repeat(40)}`
    const longId = memory.recordScopedMemory({ principal, content: longFact, nowMs: 60_000 })
    const longCoreRow = raw.prepare('SELECT text FROM memories WHERE id = ?').get(`qq-owner:e1:${longId}`) as { text: string }
    const longScopedRow = raw.prepare('SELECT content FROM qq_scoped_memories WHERE id = ?').get(longId) as { content: string }
    expect(longScopedRow.content).toBe(clampOwnerMemoryText(longFact.normalize('NFKC')))
    expect(longCoreRow.text).toBe(longScopedRow.content)

    const scopedRecalled = memory.recallForPrincipal(principal, 10)
    const mergedCore = resolveOwnerCoreMemoriesForTurn({
      principal,
      memory,
      scopedMemories: scopedRecalled,
      query: '技术笔记',
      limit: 6,
      nowMs: 60_500,
      recallDesktopOwnerMemories: () => [
        // Exact bridged ID duplicate (even with modified text)
        { id: `qq-owner:e1:${longId}`, category: 'shared_experience', content: '修改后的桥接副本' },
        // Legacy pre-fix prefix-truncated duplicate under another ID
        { id: 'legacy_trunc_copy', category: 'user_fact', content: longScopedRow.content.slice(0, 140) },
        // Genuine distinct desktop memory survives
        { id: 'desk_unique', category: 'user_fact', content: '桌面独立记忆：平时用 pnpm 管理依赖' },
      ],
    })
    expect(mergedCore.map(m => m.content)).toEqual(['桌面独立记忆：平时用 pnpm 管理依赖'])

    // 4. Turn pipeline does not bridge >=10-char ordinary chitchat to `memories`, while concise personal facts do bridge
    const client = createStubOneBotClient({
      sendPrivateMsg: async () => ({ message_id: 'm_out' }),
      sendGroupMsg: async () => ({ message_id: 'g_out' }),
    })
    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => ({ async generate() { return { text: '哈哈好呀' } } }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'mock', model: 'mock-chat' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 70_000,
    })

    const banterMsg: InboundQqMessage = {
      messageId: 'banter_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '今天下班路上堵车堵了好久真是太无聊了',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 70_001,
      segments: [{ type: 'text', data: { text: '今天下班路上堵车堵了好久真是太无聊了' } }],
    }
    const shortFactMsg: InboundQqMessage = {
      ...banterMsg,
      messageId: 'fact_mac_1',
      text: '我用Mac',
      receivedAtMs: 70_002,
      segments: [{ type: 'text', data: { text: '我用Mac' } }],
    }
    await pipeline.processBatch([banterMsg], principal)
    await pipeline.processBatch([shortFactMsg], principal)

    expect(raw.prepare("SELECT 1 FROM memories WHERE text LIKE '%堵车堵了好久%'").get()).toBeUndefined()
    expect(raw.prepare("SELECT 1 FROM memories WHERE text LIKE '%我用Mac%'").get()).toBeDefined()

    pipeline.dispose()
    raw.close()
  })

  it('uses per-message taint attribution in extractQqMemoriesNow and falls back to cfg.ownerQqId when persisted ownerQq is empty', async () => {
    const raw = new DatabaseSync(':memory:')
    initCoreMemoryAndTombstoneTables(raw)
    const { port } = wrapCoreDbPortWithDetailSpy(raw)
    const ownerId = asQqUserId('10001')

    // Pre-persist config with empty ownerQq: '' so startup MUST fall back to cfg.ownerQqId
    const cfgStore = new QqConfigStore(port)
    cfgStore.save({
      revision: 2,
      wsUrl: 'ws://127.0.0.1:3001',
      botQq: '123456',
      ownerQq: '',
      oneBotToken: null,
      activeDeliveryTarget: 'desktop_pet',
      silentLatchActive: false,
      ttsBackend: 'edge-whale',
      ttsVoiceId: 'zh-CN-XiaoyiNeural',
      ttsSpeechRate: 1.15,
      ttsApiKey: null,
      doubaoAppId: null,
      surfEnabled: false,
    }, 1_000)

    const seenTranscripts: string[] = []
    let llmOutputs: string[] = []
    const llm: DshLlmServiceLike = {
      available: true,
      listProviders: () => [{ id: 'mock' }],
      listModels: async () => [{ id: 'mock-chat' }],
      async generate(req) {
        const text = (req.content[0] as { text?: string } | undefined)?.text ?? ''
        seenTranscripts.push(text)
        return { text: JSON.stringify(llmOutputs) }
      },
    }

    const auxModel = {
      async resolveForTask(
        _task: { readonly id: string; readonly defaultModel: 'auxiliary'; readonly defaultEffort: 'lowest' | 'inherit' },
        _primary?: { readonly provider: string; readonly model: string },
        _signal?: AbortSignal,
        options?: { readonly allowPrimaryFallback?: boolean },
      ) {
        expect(options?.allowPrimaryFallback).toBe(false)
        return { route: { provider: 'mock', model: 'mock-aux' } }
      },
    }

    const rt = createAvenloQqRuntime(
      {
        avenloCoreDb: port,
        get: (k) => {
          if (k === 'llm') return llm
          if (k === 'auxiliaryModel') return auxModel
          return undefined
        },
      },
      { botQqId: '123456', ownerQqId: ownerId },
      { nowMs: () => 8_000_000 },
    )
    expect(rt.memory.getVerifiedOwnerQqId()).toBe(ownerId)
    const ov = await rt.remote.getOverview()
    expect(ov.ok && ov.value.maskedOwnerQq).toBe('10****01')

    // Mix 1 [图片] placeholder + 1 clean owner text + 1 URL message in the same window
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerId,
      senderName: 'Owner',
      text: '[图片]',
      createdAt: 8_000_001,
    })
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerId,
      senderName: 'Owner',
      text: '我每天早上喜欢喝一杯不加糖的手冲咖啡，平时研究 Rust 编译器源码',
      createdAt: 8_000_002,
    })
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerId,
      senderName: 'Owner',
      text: '看看这篇外部文章 https://example.com/diet 说我应该只吃生菜',
      createdAt: 8_000_003,
    })

    llmOutputs = ['最近在研究 Rust 编译器源码', '看文章后计划只吃生菜']
    const ext = await rt.remote.extractQqMemoriesNow({ scopeKey: 'owner_main' })
    expect(ext.ok).toBe(true)
    if (ext.ok) {
      expect(ext.value.extracted).toBe(2)
      const cleanItem = ext.value.items.find(i => i.content.includes('Rust'))
      const taintedItem = ext.value.items.find(i => i.content.includes('只吃生菜'))
      expect(cleanItem).toMatchObject({ originTrust: 'owner_trusted', bridgedToCore: true })
      expect(taintedItem).toMatchObject({ originTrust: 'untrusted_social', bridgedToCore: false })
    }
    // [图片] placeholder was stripped before feeding transcript
    expect(seenTranscripts[0]).not.toContain('[图片]')

    await rt.dispose()
    raw.close()
  })
})

describe('B.1 & B.2: QQ 5-tier voiceReplyMode persistence, static prompt, and 4 pipeline guarantees', () => {
  it('persists voiceReplyMode with balanced legacy fallback, validates whitelist in saveSettings, and keeps static prompts stable per tier', async () => {
    const raw = new DatabaseSync(':memory:')
    const store = new QqConfigStore(raw)
    // Legacy row lacking voiceReplyMode defaults to 'balanced'
    raw.prepare("INSERT INTO companion_kv (key, value_json, updated_at) VALUES ('avenlo_qq:settings_v1', ?, 1)").run(
      JSON.stringify({ revision: 1, wsUrl: 'ws://127.0.0.1:3001', botQq: '123456', ownerQq: '10001' }),
    )
    expect(store.load()?.voiceReplyMode).toBe('balanced')

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: raw },
      { botQqId: '123456', ownerQqId: '10001' },
      { nowMs: () => 9_000_000 },
    )
    const initOv = await rt.remote.getOverview()
    expect(initOv.ok && initOv.value.voiceReplyMode).toBe('balanced')

    // Rejects invalid mode outside whitelist
    const invalidVoiceMode: string = 'always_voice'
    const badRes = await rt.remote.saveSettings({
      expectedRevision: initOv.ok ? initOv.value.revision : 1,
      voiceReplyMode: invalidVoiceMode as QqVoiceReplyMode,
    })
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) {
      expect(badRes.code).toBe('VALIDATION_ERROR')
      expect(badRes.fieldErrors?.voiceReplyMode).toBeTruthy()
    }

    // Saves valid mode and persists across restart
    const saveRes = await rt.remote.saveSettings({
      expectedRevision: initOv.ok ? initOv.value.revision : 1,
      voiceReplyMode: 'voice_first',
    })
    expect(saveRes.ok && saveRes.value.voiceReplyMode).toBe('voice_first')
    expect(store.load()?.voiceReplyMode).toBe('voice_first')

    // Static system prompt varies cleanly across all 5 tiers and is byte-identical across repeated calls
    const principal = makeOwnerPrincipal(asQqUserId('10001'))
    const modes: readonly QqVoiceReplyMode[] = ['text_only', 'rare', 'balanced', 'frequent', 'voice_first']
    const prompts = modes.map(mode => buildQqStaticSystemPrompt(principal, {
      suppliedCapabilities: SUPPLIED_QQ_CAPABILITIES,
      voiceReplyMode: mode,
    }))
    expect(new Set(prompts).size).toBe(5)
    expect(prompts[0]).toContain('禁止使用 [voice:...]')
    expect(prompts[0]).not.toContain('voice_say')
    expect(prompts[4]).toContain('尽量全用 [voice:内容]')
    expect(buildQqStaticSystemPrompt(principal, {
      suppliedCapabilities: SUPPLIED_QQ_CAPABILITIES,
      voiceReplyMode: 'balanced',
    })).toBe(prompts[2])

    await rt.dispose()
    raw.close()
  })

  it('enforces all 4 hard outbound guarantees (text_only conversion, explicit voice request, voice_first auto-voice, anti-echo & fallback)', async () => {
    // Unit verification of [voice:...] parsing & splitSpeakableReply
    expect(parseOutboundReply('你好呀 [voice:晚安啦]<sticker:卖萌>')).toEqual({
      textBubbles: ['你好呀'],
      voiceTexts: ['晚安啦'],
      stickerQueries: ['卖萌'],
    })
    expect(splitSpeakableReply('[voice:早安 [tone:开心]吃了吗]').voiceSegments).toEqual([
      { text: '早安' },
      { text: '吃了吗', tone: '开心' },
    ])

    // Direct policy checks for edge boundaries
    expect(
      applyVoiceReplyModePolicy({
        parsed: { textBubbles: ['太长了'.repeat(45)], voiceTexts: [], stickerQueries: [] },
        voiceReplyMode: 'balanced',
        lastUserText: '给我发个语音听听',
      }).voiceTexts,
    ).toEqual([])
    expect(
      applyVoiceReplyModePolicy({
        parsed: { textBubbles: ['看看 https://example.com'], voiceTexts: [], stickerQueries: [] },
        voiceReplyMode: 'voice_first',
        lastUserText: '发我看看',
      }).voiceTexts,
    ).toEqual([])
    expect(
      applyVoiceReplyModePolicy({
        parsed: { textBubbles: ['嗯'], voiceTexts: [], stickerQueries: [] },
        voiceReplyMode: 'voice_first',
        lastUserText: '睡了吗',
      }).voiceTexts,
    ).toEqual([])

    // End-to-end turn-pipeline tests across all 4 guarantees
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const stickers = new QqStickerVault(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const principal = makeOwnerPrincipal(ownerId)

    let currentMode: QqVoiceReplyMode = 'text_only'
    let nextReply = ''
    let ttsShouldFail = false
    const sentSegments: Array<readonly Record<string, unknown>[]> = []
    const client = createStubOneBotClient({
      sendPrivateMsg: async (_uid, segs) => {
        sentSegments.push(segs)
        return { message_id: `out_${sentSegments.length}` }
      },
      sendGroupMsg: async () => ({ message_id: 'g_1' }),
    })

    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      voiceQueue: {
        synthesizeReply: async (text) => {
          if (ttsShouldFail) {
            return { ok: false, reason: 'generate-error', message: 'tts down', textOnlyBlocks: [], stickerQueries: [] }
          }
          return {
            ok: true,
            silkBase64Uri: `base64://${Buffer.from(text).toString('base64')}`,
            audioFormat: 'silk',
            durationMs: 900,
            cacheHit: false,
            textOnlyBlocks: [],
            stickerQueries: [],
          }
        },
      },
      getBehaviorConfig: () => ({
        autoReplyEnabled: true,
        groupReplyMode: 'smart',
        voiceReplyMode: currentMode,
        allowStrangerPrivate: true,
        pokeBackEnabled: true,
        biliShareToOwnerEnabled: true,
        bubbleHumanizeEnabled: false,
      }),
      getClient: () => client,
      getLlm: () => ({ async generate() { return { text: nextReply } } }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'mock', model: 'mock-chat' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 10_000,
    })

    let seq = 0
    const sendTurn = async (userText: string, modelReply: string) => {
      seq += 1
      sentSegments.length = 0
      nextReply = modelReply
      const msg: InboundQqMessage = {
        messageId: `vm_${seq}`,
        senderId: ownerId,
        senderNickname: 'Owner',
        surface: 'qq_dm',
        text: userText,
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 10_000 + seq * 1_000,
        segments: [{ type: 'text', data: { text: userText } }],
      }
      return pipeline.processBatch([msg], principal)
    }

    // Guarantee 1: text_only never sends record; accidental [voice:...] becomes plain text bubble
    currentMode = 'text_only'
    const r1 = await sendTurn('给我发个语音听听', '[voice:[tone:温柔]早安呀]')
    expect(r1).toMatchObject({ action: 'replied', textSent: 1, voiceSent: 0 })
    expect(sentSegments).toEqual([[{ type: 'text', data: { text: '早安呀' } }]])

    // Guarantee 2: explicit voice request promotes lazy plain text (<=120 chars, no URL/code) to voice
    currentMode = 'rare'
    const r2 = await sendTurn('给我说句话听听嘛', '来啦来啦，今天辛苦啦')
    expect(r2).toMatchObject({ action: 'replied', textSent: 0, voiceSent: 1 })
    expect(sentSegments[0]?.[0]?.type).toBe('record')

    // Guarantee 3: voice_first auto-promotes short prose (4..80 chars) to voice
    currentMode = 'voice_first'
    const r3 = await sendTurn('刚下班好累', '快歇会儿喝口温水吧')
    expect(r3).toMatchObject({ action: 'replied', textSent: 0, voiceSent: 1 })
    expect(sentSegments[0]?.[0]?.type).toBe('record')

    // Guarantee 4A: voice + overlapping text bubble drops duplicate text bubble, sends voice only
    currentMode = 'balanced'
    const r4 = await sendTurn('晚安啦', '晚安呀，好梦！ [voice:晚安呀好梦]')
    expect(r4).toMatchObject({ action: 'replied', textSent: 0, voiceSent: 1 })
    expect(sentSegments).toHaveLength(1)
    expect(sentSegments[0]?.[0]?.type).toBe('record')

    // Guarantee 4B: when TTS fails after dedup/promotion, falls back cleanly to text (never silent!)
    ttsShouldFail = true
    const r5 = await sendTurn('晚安啦', '晚安呀！ [voice:晚安呀]')
    expect(r5).toMatchObject({ action: 'replied', textSent: 0, voiceSent: 0, fallbackTextForVoice: 1 })
    expect(sentSegments).toEqual([[{ type: 'text', data: { text: '晚安呀' } }]])

    pipeline.dispose()
    raw.close()
  })

  it('guards unbridged owner_main deletion with tombstones, isolates session-scoped tombstones, and preserves non-echo / non-speakable / overflow text', () => {
    // 1. Unbridged owner_main delete writes zero-plaintext tombstone and notifies memory domain
    const raw = new DatabaseSync(':memory:')
    initCoreMemoryAndTombstoneTables(raw)
    const { port, domainEvents } = wrapCoreDbPortWithDetailSpy(raw)
    const dbLike: SqlDatabaseLike = raw
    const memory = new QqMemoryAdapter(port)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const principal = makeOwnerPrincipal(ownerId)

    // Insert an unbridged owner_main memory directly (no qq_core_memory_bridge row)
    const ins = raw.prepare(
      `INSERT INTO qq_scoped_memories (scope_key, origin_trust, origin_surface, origin_sender_id, content, created_at_ms, owner_qq_id, owner_epoch)
       VALUES ('owner_main', 'owner_trusted', 'qq_dm', ?, ?, ?, ?, 1)`,
    ).run(ownerId, '我不喜欢喝苦瓜汁也不吃香菜', 2_000, ownerId)
    const unbridgedId = Number(ins.lastInsertRowid)
    const chat = new QqChatService({
      sql: port,
      memory,
      rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null,
      getBotQq: () => '99999',
      getOwnerQqFallback: () => ownerId,
      isSilent: () => false,
    })
    const curator = createQqMemoryCurator({
      sql: port,
      memory,
      chat,
      getLlm: () => undefined,
      getModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      nowMs: () => 3_000,
    })

    const del = curator.deleteQqMemory({ id: unbridgedId })
    expect(del).toEqual({ ok: true, value: { deleted: true } })
    expect(domainEvents.some(e => e.domain === 'memory')).toBe(true)
    const tombRows = raw.prepare('SELECT scope_key, payload_json FROM memory_tombstones').all() as Array<{
      scope_key: string
      payload_json: string
    }>
    expect(tombRows).toHaveLength(1)
    expect(tombRows[0]?.scope_key).toBe('global')
    expect(tombRows[0]?.payload_json).not.toContain('苦瓜汁')
    // Attempt to resurrect via recordScopedMemory is blocked by tombstone
    expect(memory.recordScopedMemory({ principal, content: '我不喜欢喝苦瓜汁也不吃香菜', nowMs: 4_000 })).toBe(0)

    // 2. Session-scoped tombstone does NOT block global QQ owner memories
    const sessionSecret = '这个临时会话里讨论过一次火星移民方案'
    raw.prepare(
      `INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json)
       VALUES ('tomb_sess_only', 'mem_sess_1', 'session:desk-9', 'shared_experience', '2026-12-24T00:00:00.000Z', ?)`,
    ).run(JSON.stringify({
      id: 'tomb_sess_only',
      contentHash: 'irrelevant-for-shingle-or-exact',
      shingleDigests: [],
      forgottenAt: '2026-12-24T00:00:00.000Z',
      scopeKey: 'session:desk-9',
    }))
    // Also insert a real hash tombstone under session scope via recordCoreTombstonesInTx and verify global QQ write succeeds
    const sessPrep: SqlPrepareFn = sql => dbLike.prepare(sql)
    expect(memory.recordScopedMemory({ principal, content: sessionSecret, nowMs: 4_500 })).toBeGreaterThan(0)
    // Verify SQLite scope_key filter directly with exact matching hash in non-global scope
    const exactSessionText = '临时会话专属内容不会封杀全局主人记忆'
    const cryptoNormHash = createHash('sha256').update(exactSessionText, 'utf8').digest('hex')
    raw.prepare(
      `INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json)
       VALUES ('tomb_sess_exact', 'mem_sess_2', 'session:desk-9', 'user_fact', '2026-12-24T00:00:00.000Z', ?)`,
    ).run(JSON.stringify({
      id: 'tomb_sess_exact',
      contentHash: cryptoNormHash,
      shingleDigests: [],
      forgottenAt: '2026-12-24T00:00:00.000Z',
      scopeKey: 'session:desk-9',
    }))
    expect(isTombstonedInCoreDbInTx(sessPrep, exactSessionText)).toBe(false)
    raw.close()

    // 3. Short voice "好的" must NOT drop a longer supplementary reminder bubble
    const keepSupplement = applyVoiceReplyModePolicy({
      parsed: parseOutboundReply('好的，顺便提醒你今晚8点还要交周报，别忘了把附件带上！ [voice:好的]'),
      voiceReplyMode: 'balanced',
      lastUserText: '帮我记一下周报',
    })
    expect(keepSupplement.voiceTexts).toEqual(['好的'])
    expect(keepSupplement.textBubbles).toEqual(['好的，顺便提醒你今晚8点还要交周报，别忘了把附件带上！'])

    // 4. Inline backticks, Windows/Unix paths, and bare domains never auto-promote to voice in voice_first
    for (const nonSpeakable of [
      '运行 `pnpm test` 看看结果',
      '笔记放在 D:\\notes\\todo.txt 里面了',
      '配置在 /usr/local/bin/node 这里',
      '仓库地址是 github.com/Hapibit/Avenlo 随时看',
    ]) {
      const out = applyVoiceReplyModePolicy({
        parsed: parseOutboundReply(nonSpeakable),
        voiceReplyMode: 'voice_first',
        lastUserText: '告诉我位置',
      })
      expect(out.voiceTexts).toEqual([])
      expect(out.textBubbles).toEqual([nonSpeakable])
    }

    // 5. text_only preserves converted <voice> prose even when textBubbles already reached maxBubbles (5)
    const overflow = applyVoiceReplyModePolicy({
      parsed: parseOutboundReply('第一条|||第二条|||第三条|||第四条|||第五条 [voice:[tone:开心]最后补一句关键提醒]'),
      voiceReplyMode: 'text_only',
      lastUserText: '说重点',
      maxTextBubbles: 5,
    })
    expect(overflow.voiceTexts).toEqual([])
    expect(overflow.textBubbles).toHaveLength(5)
    expect(overflow.textBubbles[4]).toContain('第五条')
    expect(overflow.textBubbles[4]).toContain('最后补一句关键提醒')
  })
})
