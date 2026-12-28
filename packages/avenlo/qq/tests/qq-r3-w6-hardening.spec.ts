import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  ALLOWED_SOCIAL_TOOLS,
  filterToolsForQqPrincipal,
  FORBIDDEN_SOCIAL_TOOLS,
  isSocialSafeTool,
  resolveQqTurnPrincipal,
} from '../src/memory-lens-policy.ts'
import { isTombstonedInCoreDbInTx } from '../src/memory-tombstone-guard.ts'
import { QqMemoryAdapter } from '../src/memory-lens.ts'
import { QqOneBotClient, type WebSocketLike } from '../src/onebot-client.ts'
import { queryCoreOwnerMemories } from '../src/owner-memory-bridge.ts'
import { QqStickerVault } from '../src/stickers-store.ts'
import { createQqTurnPipeline } from '../src/turn-pipeline.ts'
import {
  asQqGroupId,
  asQqUserId,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type SqlDatabaseLike,
  type SqlPrepareFn,
} from '../src/types.ts'
import { CompanionSurfLedger } from '../src/video-surf.ts'
import type { QqVoiceQueue } from '../src/voice-queue.ts'

function initCoreMemoryTables(raw: DatabaseSync, initialDocRev = 1): void {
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
  `)
}

describe('R3-W6: social tool default-deny allowlist', () => {
  it('blocks companion profile/posture/diary/schedule, all avenlo_memory_*, pet, and unlisted tools on non-owner scopes while preserving safe capabilities', () => {
    const ownerId = asQqUserId('100001')
    const peerId = asQqUserId('200002')
    const groupId = asQqGroupId('888888')

    const ownerPrincipal = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm-owner',
        senderId: ownerId,
        senderNickname: 'Owner',
        surface: 'qq_dm',
        text: 'hello',
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 1_000,
        segments: [],
      }],
      verifiedOwnerQqId: ownerId,
    })
    const socialDm = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm-dm',
        senderId: peerId,
        senderNickname: 'Peer',
        surface: 'qq_dm',
        text: 'hello',
        isMentionBot: false,
        isReplyToBot: false,
        receivedAtMs: 1_001,
        segments: [],
      }],
      verifiedOwnerQqId: ownerId,
    })
    const socialGroup = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm-grp',
        senderId: ownerId,
        senderNickname: 'Owner',
        surface: 'qq_group',
        groupId,
        text: 'hello',
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 1_002,
        segments: [],
      }],
      verifiedOwnerQqId: ownerId,
    })

    const candidates = [
      'sticker_send',
      'voice_say',
      'avenlo_companion_profile_set',
      'avenlo_companion_posture',
      'avenlo_companion_diary_write',
      'avenlo_companion_schedule_set',
      'avenlo_companion_get',
      'avenlo_memory_index',
      'avenlo_memory_search',
      'avenlo_memory_draft',
      'avenlo_memory_review',
      'avenlo_memory_forget',
      'avenlo_memory_propose',
      'avenlo_memory_experience',
      'avenlo_memory_study_review',
      'avenlo_memory_remember',
      'avenlo_pet_feed',
      'avenlo_qq_send',
      'bash',
      'mcp__future_unlisted_tool',
    ]

    expect(filterToolsForQqPrincipal(candidates, socialDm)).toEqual(['sticker_send', 'voice_say'])
    expect(filterToolsForQqPrincipal(candidates, socialGroup)).toEqual(['sticker_send', 'voice_say'])
    expect(filterToolsForQqPrincipal(candidates, ownerPrincipal)).toEqual(candidates)

    expect(ALLOWED_SOCIAL_TOOLS.has('sticker_send')).toBe(true)
    expect(ALLOWED_SOCIAL_TOOLS.has('voice_say')).toBe(true)
    expect(isSocialSafeTool('avenlo_companion_profile_set')).toBe(false)
    expect(isSocialSafeTool('avenlo_memory_search')).toBe(false)
    expect(isSocialSafeTool('avenlo_pet_anything')).toBe(false)
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_companion_profile_set')).toBe(true)
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_companion_posture')).toBe(true)
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_memory_search')).toBe(true)
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_pet_organize')).toBe(false)
  })
})

describe('R3-W6: owner rebind invalidates supersededBy chains without poisoning new owner tombstones', () => {
  it('follows multi-hop supersededBy chains and cyclic chains during bindVerifiedOwner so evolved prior-owner memories cannot stay active', () => {
    const raw = new DatabaseSync(':memory:')
    initCoreMemoryTables(raw, 3)
    try {
      const dbLike: SqlDatabaseLike = raw
      const prepare: SqlPrepareFn = sql => dbLike.prepare(sql)
      const mem = new QqMemoryAdapter(raw)
      const ownerA = asQqUserId('100001')
      const ownerB = asQqUserId('200002')

      mem.bindVerifiedOwner(ownerA, 'Alice', 1_000)
      const turnA = resolveQqTurnPrincipal({
        messages: [{
          messageId: 'a-1',
          senderId: ownerA,
          senderNickname: 'Alice',
          surface: 'qq_dm',
          text: '我喜欢喝热拿铁不加糖',
          isMentionBot: false,
          isReplyToBot: false,
          receivedAtMs: 1_500,
          segments: [],
        }],
        verifiedOwnerQqId: ownerA,
      })
      const midA1 = mem.recordScopedMemory({
        principal: turnA,
        content: '我喜欢喝热拿铁不加糖',
        nowMs: 1_500,
      })
      const midA2 = mem.recordScopedMemory({
        principal: turnA,
        content: '我住在深圳南山区',
        nowMs: 1_600,
      })
      const rootCoreId1 = `qq-owner:e1:${midA1}`
      const rootCoreId2 = `qq-owner:e1:${midA2}`
      const evolvedIso = '2026-12-25T10:00:00.000Z'

      // Evolve rootCoreId1 -> desk_mid -> desk_final (active)
      raw.prepare("UPDATE memories SET status = 'superseded', payload_json = ? WHERE id = ?")
        .run(JSON.stringify({ id: rootCoreId1, status: 'superseded', supersededBy: 'desk_mid' }), rootCoreId1)
      raw.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'superseded', 'user_fact', 'profile', 'global', NULL, ?, 2, ?, NULL, ?, ?)`,
      ).run('desk_mid', '主人偏好热拿铁燕麦奶', evolvedIso, evolvedIso, JSON.stringify({
        id: 'desk_mid',
        status: 'superseded',
        supersededBy: 'desk_final',
      }))
      raw.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, 3, ?, NULL, ?, ?)`,
      ).run('desk_final', '主人每天早上喝热燕麦拿铁不加糖', evolvedIso, evolvedIso, JSON.stringify({
        id: 'desk_final',
        status: 'active',
      }))

      // Make rootCoreId2 point to a cyclic superseded chain to confirm cycle safety
      raw.prepare("UPDATE memories SET status = 'superseded', payload_json = ? WHERE id = ?")
        .run(JSON.stringify({ id: rootCoreId2, status: 'superseded', supersededBy: 'cyc_other' }), rootCoreId2)
      raw.prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'superseded', 'user_fact', 'profile', 'global', NULL, ?, 4, ?, NULL, ?, ?)`,
      ).run('cyc_other', '主人常住深圳', evolvedIso, evolvedIso, JSON.stringify({
        id: 'cyc_other',
        status: 'superseded',
        supersededBy: rootCoreId2,
      }))

      // Rebind to Owner B
      mem.bindVerifiedOwner(ownerB, 'Bob', 2_000)

      // Final evolved active row MUST be invalidated
      const finalRow = raw.prepare('SELECT status, valid_to, payload_json FROM memories WHERE id = ?').get('desk_final') as {
        status: string
        valid_to: string | null
        payload_json: string
      }
      expect(finalRow.status).toBe('invalidated')
      expect(finalRow.valid_to).toBeTruthy()
      expect(JSON.parse(finalRow.payload_json)).toMatchObject({ status: 'invalidated' })

      // Owner B core recall MUST NOT see Alice's evolved memory
      expect(queryCoreOwnerMemories(prepare, { query: '拿铁', limit: 10, nowMs: 2_500 })).toEqual([])

      // doc_rev bumped once; memory_tombstones NOT poisoned for new Owner B
      const docRevRow = raw.prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value: string }
      expect(Number(docRevRow.value)).toBeGreaterThan(3)
      expect(isTombstonedInCoreDbInTx(prepare, '我喜欢喝热拿铁不加糖')).toBe(false)
      expect(isTombstonedInCoreDbInTx(prepare, '主人每天早上喝热燕麦拿铁不加糖')).toBe(false)

      // Owner B can still record and bridge overlapping preferences cleanly
      const turnB = resolveQqTurnPrincipal({
        messages: [{
          messageId: 'b-1',
          senderId: ownerB,
          senderNickname: 'Bob',
          surface: 'qq_dm',
          text: '我喜欢喝热拿铁不加糖',
          isMentionBot: false,
          isReplyToBot: false,
          receivedAtMs: 3_000,
          segments: [],
        }],
        verifiedOwnerQqId: ownerB,
      })
      mem.recordScopedMemory({ principal: turnB, content: '我喜欢喝热拿铁不加糖', nowMs: 3_000 })
      const hitsB = queryCoreOwnerMemories(prepare, { query: '热拿铁', limit: 5, nowMs: 3_100 })
      expect(hitsB).toHaveLength(1)
      expect(hitsB[0]?.id).toMatch(/^qq-owner:e2:/u)
    } finally {
      raw.close()
    }
  })
})

describe('R3-W6: turn-pipeline releases dedup reservation on send_failed and commits after delivery', () => {
  it('allows replay recovery after send_failed while still deduplicating after successful delivery', async () => {
    const raw = new DatabaseSync(':memory:')
    try {
      const memory = new QqMemoryAdapter(raw)
      const stickers = new QqStickerVault(raw)
      const surf = new CompanionSurfLedger(raw)
      const ownerId = asQqUserId('100001')
      memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

      let failSend = true
      const sentTexts: string[] = []
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
      const socket: WebSocketLike = {
        readyState: 1,
        send(rawFrame: string) {
          const parsed = JSON.parse(rawFrame) as {
            action: string
            echo: string
            params?: { message?: Array<{ type?: string; data?: { text?: string } }> }
          }
          if (failSend) {
            for (const fn of handlers.get('message') ?? []) {
              fn(JSON.stringify({ status: 'failed', retcode: 1400, data: null, echo: parsed.echo }))
            }
            return
          }
          const text = parsed.params?.message?.map(s => s.data?.text ?? '').join('') ?? ''
          sentTexts.push(text)
          for (const fn of handlers.get('message') ?? []) {
            fn(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 'out-1' }, echo: parsed.echo }))
          }
        },
        close() {},
        on(event, listener) {
          const list = handlers.get(event) ?? []
          list.push(listener as (...args: unknown[]) => void)
          handlers.set(event, list)
        },
      }
      const client = new QqOneBotClient({
        wsUrl: 'ws://127.0.0.1:3001',
        selfQqId: '123456',
        createSocket: async () => socket,
      })
      await client.connect()

      const llm: DshLlmServiceLike = {
        available: true,
        async *stream() {
          yield { type: 'text-delta', text: '已收到并回复' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }

      const noopVoiceQueue: QqVoiceQueue = {
        async synthesizeReply() {
          return {
            ok: false,
            reason: 'empty-speakable',
            message: 'unused',
            textOnlyBlocks: [],
            stickerQueries: [],
          }
        },
      }

      const pipeline = createQqTurnPipeline({
        memory,
        stickers,
        surf,
        voiceQueue: noopVoiceQueue,
        getClient: () => client,
        getLlm: () => llm,
        getAttachments: () => undefined,
        getVoiceAsr: () => undefined,
        getFocusState: () => 'L3_DEEP_IDLE',
        getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
        isSilent: () => false,
        isDisposed: () => false,
        sleep: async () => {},
        nowMs: () => 5_000,
      })

      const msg: InboundQqMessage = {
        messageId: 'replay-msg-101',
        senderId: ownerId,
        senderNickname: 'Owner',
        surface: 'qq_dm',
        text: '测试断线重放',
        isMentionBot: false,
        isReplyToBot: false,
        receivedAtMs: 5_000,
        segments: [{ type: 'text', data: { text: '测试断线重放' } }],
      }
      const principal = resolveQqTurnPrincipal({ messages: [msg], verifiedOwnerQqId: ownerId })

      // 1. Transport fails -> skipped with send_failed AND dedup ID NOT durably persisted
      const firstAttempt = await pipeline.processBatch([msg], principal)
      expect(firstAttempt).toEqual({ action: 'skipped', reason: 'send_failed' })
      expect(memory.hasProcessedMessageId('owner_main', 'replay-msg-101')).toBe(false)
      expect(sentTexts).toEqual([])

      // 2. Reconnect replays the same messageId -> succeeds and commits dedup ID
      failSend = false
      const replayAttempt = await pipeline.processBatch([msg], principal)
      expect(replayAttempt).toMatchObject({ action: 'replied', textSent: 1 })
      expect(sentTexts).toEqual(['已收到并回复'])
      expect(memory.hasProcessedMessageId('owner_main', 'replay-msg-101')).toBe(true)

      // 3. Subsequent duplicate after confirmed delivery is cleanly dropped
      const dupAttempt = await pipeline.processBatch([msg], principal)
      expect(dupAttempt).toEqual({ action: 'skipped', reason: 'duplicate_message_id' })
      expect(sentTexts).toEqual(['已收到并回复'])

      pipeline.dispose()
      client.dispose()
    } finally {
      raw.close()
    }
  })
})
