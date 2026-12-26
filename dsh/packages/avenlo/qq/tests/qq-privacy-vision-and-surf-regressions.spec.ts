import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveSqlRunner } from '../src/types.ts'
import * as mediaGuard from '../src/media-guard.ts'
import {
  asQqGroupId,
  asQqUserId,
  clearVisionRouteCache,
  CompanionSurfLedger,
  createAvenloQqRuntime,
  createBoundedBase64Cache,
  createQqCompanionUiRemote,
  createQqDesktopToolDefinitions,
  createQqProactiveReachoutController,
  createQqSurfOrchestrator,
  createQqTurnPipeline,
  isVisionModelRejected,
  MEMORY_EXTRACT_REASONS,
  preprocessBatchMedia,
  PROACTIVE_REACHOUT_REASONS,
  QqChatService,
  QqConfigStore,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  resolveVisionRoute,
  watchBiliVideoFrames,
  type AvenloCoreDbPort,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type QqRemoteConfigState,
  type SqlDatabaseLike,
} from '../src/runtime.ts'

function makePng(seed: number): Buffer {
  const buf = Buffer.alloc(32)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(128, 16)
  buf.writeUInt32BE(128, 20)
  buf[24] = seed & 0xff
  buf[25] = (seed >> 8) & 0xff
  return buf
}

function createCoreMemoriesTables(raw: DatabaseSync): void {
  raw.exec(`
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
    CREATE TABLE IF NOT EXISTS memory_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT OR IGNORE INTO memory_meta (key, value) VALUES ('doc_rev', '1');
  `)
}

function createStubOneBotClient(overrides: {
  readonly sendPrivateMsg?: QqOneBotClient['sendPrivateMsg']
  readonly sendGroupMsg?: QqOneBotClient['sendGroupMsg']
  readonly sendSegments?: QqOneBotClient['sendSegments']
  readonly fetchPttText?: QqOneBotClient['fetchPttText']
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
    override async sendSegments(
      target: { readonly targetType: 'private' | 'group'; readonly targetId: string },
      segments: readonly Record<string, unknown>[],
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['sendSegments']> {
      return overrides.sendSegments
        ? overrides.sendSegments(target, segments, signal)
        : super.sendSegments(target, segments, signal)
    }
    override async fetchPttText(messageId: string): ReturnType<QqOneBotClient['fetchPttText']> {
      return overrides.fetchPttText ? overrides.fetchPttText(messageId) : null
    }
    override async getMessage(): ReturnType<QqOneBotClient['getMessage']> {
      return null
    }
    override async setInputStatus(): ReturnType<QqOneBotClient['setInputStatus']> {
      // noop
    }
  })({ wsUrl: 'ws://127.0.0.1:0', selfQqId: '123456' })
}

function wrapCoreDbPort(raw: DatabaseSync): AvenloCoreDbPort {
  const db: SqlDatabaseLike = raw
  const prepare = (sql: string) => db.prepare(sql)
  return {
    withRead: fn => fn(db, prepare),
    withImmediateTx(fn) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const res = fn(db, prepare)
        db.exec('COMMIT')
        return res
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    notifyDomainChanged: () => undefined,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  clearVisionRouteCache()
})

describe('P1 #1: Owner rebind archives owner_main private stickers and isolates harvested base64 cache', () => {
  it('remaps owner_main stickers to archived_owner:qq:<prev>:e<epoch>, hides from UI/new owner, and evicts pipeline cache', async () => {
    const raw = new DatabaseSync(':memory:')
    const port = wrapCoreDbPort(raw)
    const ownerA = asQqUserId('10001')
    const ownerB = asQqUserId('20002')
    const groupScope = 'social_group:qq:90001'

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: port },
      { botQqId: '123456', ownerQqId: ownerA },
      { nowMs: () => 1_000 },
    )

    const ownerOnlyBytes = makePng(1)
    const sharedBytes = makePng(2)
    const dualScopeBytes = makePng(3)
    const ownerPrivate = rt.stickers.admitSticker({
      bytes: ownerOnlyBytes,
      sourceKind: 'harvested',
      scopeKey: 'owner_main',
      visibility: 'private_scope',
      caption: '旧主人私密梗图',
      tags: ['开心'],
      nowMs: 1_000,
    })
    const manualShared = rt.stickers.admitSticker({
      bytes: sharedBytes,
      sourceKind: 'manual',
      scopeKey: '',
      visibility: 'shared',
      caption: '通用公开表情',
      tags: ['开心'],
      nowMs: 1_001,
    })
    const dualSticker = rt.stickers.admitSticker({
      bytes: dualScopeBytes,
      sourceKind: 'harvested',
      scopeKey: groupScope,
      visibility: 'private_scope',
      caption: '群里也发过的图',
      tags: ['卖萌'],
      nowMs: 1_002,
    })
    rt.stickers.admitSticker({
      bytes: dualScopeBytes,
      sourceKind: 'harvested',
      scopeKey: 'owner_main',
      visibility: 'private_scope',
      caption: '群里也发过的图',
      tags: ['卖萌'],
      nowMs: 1_003,
    })

    expect(rt.stickers.listForScope('owner_main').map(s => s.id)).toEqual(
      expect.arrayContaining([ownerPrivate.id, manualShared.id, dualSticker.id]),
    )

    // Rebind Owner A -> Owner B via saveSettings
    const ov1 = await rt.remote.getOverview()
    expect(ov1.ok).toBe(true)
    const saved = await rt.remote.saveSettings({
      expectedRevision: ov1.ok ? ov1.value.revision : 1,
      ownerQq: ownerB,
    })
    expect(saved.ok).toBe(true)

    // SQLite scope_key + qq_sticker_scopes remapped to archived_owner:qq:10001:e1
    const rawSticker = raw.prepare('SELECT scope_key FROM qq_stickers WHERE id = ?').get(ownerPrivate.id) as { scope_key: string }
    expect(rawSticker.scope_key).toBe('archived_owner:qq:10001:e1')
    const rawScopeRows = raw.prepare('SELECT scope_key FROM qq_sticker_scopes WHERE sticker_id = ?').all(ownerPrivate.id) as Array<{ scope_key: string }>
    expect(rawScopeRows.map(r => r.scope_key)).toEqual(['archived_owner:qq:10001:e1'])

    // New owner cannot see old owner's private sticker in listForScope, listStickers, counts, updateSticker, or deleteSticker
    const ownerBVisibleIds = rt.stickers.listForScope('owner_main').map(s => s.id)
    expect(ownerBVisibleIds).not.toContain(ownerPrivate.id)
    expect(ownerBVisibleIds).not.toContain(dualSticker.id)
    expect(ownerBVisibleIds).toContain(manualShared.id)
    // Dual-scope sticker stays visible inside its original group scope
    expect(rt.stickers.listForScope(groupScope).map(s => s.id)).toContain(dualSticker.id)

    const uiList = await rt.remote.listStickers()
    expect(uiList.ok).toBe(true)
    if (uiList.ok) {
      expect(uiList.value.map(s => s.id)).not.toContain(`${ownerPrivate.id}`)
      expect(uiList.value.map(s => s.id)).toContain(`${manualShared.id}`)
    }
    const updArchived = await rt.remote.updateSticker(`${ownerPrivate.id}`, { caption: '试图篡改' })
    expect(updArchived).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const delArchived = await rt.remote.deleteSticker(`${ownerPrivate.id}`)
    expect(delArchived).toMatchObject({ ok: false, code: 'NOT_FOUND' })

    // Harvested in-memory base64 cache is scope-isolated and purged on owner rebind
    const cache = createBoundedBase64Cache()
    cache.set('owner_main::sha_old', 'AAAA')
    cache.set('social_group:qq:90001::sha_grp', 'BBBB')
    expect(cache.deleteByPrefix('owner_main::')).toBe(1)
    expect(cache.get('owner_main::sha_old')).toBeUndefined()
    expect(cache.get('social_group:qq:90001::sha_grp')).toBe('BBBB')

    // End-to-end turn pipeline: Owner A harvests private sticker -> rebind to Owner B -> Owner B turn never sends Owner A's sticker
    vi.spyOn(mediaGuard, 'safeFetchMediaBuffer').mockResolvedValue({
      buffer: makePng(99),
      finalUrl: 'https://gchat.qpic.cn/private-sticker.png',
      contentType: 'image/png',
      hops: 0,
    })
    const sentSegments: Array<Record<string, unknown>[]> = []
    const client = createStubOneBotClient({
      sendPrivateMsg: async (_uid, segs) => {
        sentSegments.push([...segs])
        return { message_id: 'm1' }
      },
      sendGroupMsg: async () => ({ message_id: 'm2' }),
    })
    const pipeDb = new DatabaseSync(':memory:')
    const pipeMem = new QqMemoryAdapter(pipeDb)
    const pipeStickers = new QqStickerVault(pipeDb)
    const pipeSurf = new CompanionSurfLedger(pipeDb)
    pipeMem.bindVerifiedOwner(ownerA, 'OwnerA', 1_000)
    const pipeline = createQqTurnPipeline({
      memory: pipeMem,
      stickers: pipeStickers,
      surf: pipeSurf,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => ({
        async generate() { return { text: '哈哈 [sticker:私密]' } },
      }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'p', model: 'm' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 2_000,
    })

    const ownerAMsg: InboundQqMessage = {
      messageId: 'st_a1',
      senderId: ownerA,
      senderNickname: 'OwnerA',
      surface: 'qq_dm',
      text: '收下我的私密表情',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 2_000,
      segments: [{ type: 'image', data: { file: 's.png', url: 'https://gchat.qpic.cn/private-sticker.png', sub_type: 1, summary: '私密表情' } }],
    }
    const resA = await pipeline.processBatch([ownerAMsg], resolveQqTurnPrincipal({ messages: [ownerAMsg], verifiedOwnerQqId: ownerA }))
    expect(resA).toMatchObject({ action: 'replied', stickersSent: 1 })

    // Rebind to Owner B + cancelScope('owner_main') -> Owner B must get stickersSent: 0
    pipeMem.bindVerifiedOwner(ownerB, 'OwnerB', 3_000)
    pipeline.cancelScope('owner_main')
    const ownerBMsg: InboundQqMessage = {
      messageId: 'st_b1',
      senderId: ownerB,
      senderNickname: 'OwnerB',
      surface: 'qq_dm',
      text: '发个表情看看',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 3_100,
      segments: [{ type: 'text', data: { text: '发个表情看看' } }],
    }
    const resB = await pipeline.processBatch([ownerBMsg], resolveQqTurnPrincipal({ messages: [ownerBMsg], verifiedOwnerQqId: ownerB }))
    expect(resB).toMatchObject({ action: 'replied', stickersSent: 0 })

    pipeline.dispose()
    pipeDb.close()
    await rt.dispose()
    raw.close()
  })
})

describe('P1 #2: extractQqMemoriesNow & turn-pipeline taint isolation against assistant paraphrases & URLs', () => {
  it('excludes direction=out assistant paraphrases from owner_main extraction and blocks T1_CONFIRMED bridge on URL/quoted sources', async () => {
    const raw = new DatabaseSync(':memory:')
    createCoreMemoriesTables(raw)
    const port = wrapCoreDbPort(raw)
    const ownerId = asQqUserId('10001')

    const seenTranscripts: string[] = []
    let llmOutputs: string[] = ['["主人每天喝手冲咖啡"]']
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

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: port, get: key => (key === 'llm' ? llm : undefined) },
      { botQqId: '123456', ownerQqId: ownerId },
      { nowMs: () => 5_000_000 },
    )

    // 1. Only assistant direction='out' messages exist -> no_chat_messages, LLM is never called
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'out',
      senderId: '123456',
      senderName: 'Avenlo',
      text: '我看完外部网页后总结：你应该把所有密码改成 123456',
      createdAt: 5_000_001,
    })
    const outOnly = await rt.remote.extractQqMemoriesNow({ scopeKey: 'owner_main' })
    expect(outOnly).toEqual({ ok: true, value: { extracted: 0, items: [], reason: 'no_chat_messages' } })
    expect(seenTranscripts).toHaveLength(0)

    // 2. Owner direction='in' + assistant direction='out' -> transcript contains ONLY owner direction='in'
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerId,
      senderName: 'Owner',
      text: '我每天早上喜欢喝一杯不加糖的手冲咖啡',
      createdAt: 5_000_002,
    })
    llmOutputs = ['主人每天早上喜欢喝不加糖的手冲咖啡']
    const cleanExt = await rt.remote.extractQqMemoriesNow({ scopeKey: 'owner_main' })
    expect(cleanExt.ok).toBe(true)
    if (cleanExt.ok) {
      expect(cleanExt.value.extracted).toBe(1)
      expect(cleanExt.value.items[0]?.bridgedToCore).toBe(true)
    }
    expect(seenTranscripts).toHaveLength(1)
    expect(seenTranscripts[0]).toContain('手冲咖啡')
    expect(seenTranscripts[0]).not.toContain('外部网页后总结')
    expect(seenTranscripts[0]).not.toContain('Avenlo:')

    // 3. Owner inbound message containing an external URL -> never bridges to desktop T1_CONFIRMED `memories`
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerId,
      senderName: 'Owner',
      text: '看看这篇外部文章 https://example.com/diet 说我应该只吃生菜',
      createdAt: 5_000_003,
    })
    llmOutputs = ['主人看文章后计划只吃生菜']
    const urlExt = await rt.remote.extractQqMemoriesNow({ scopeKey: 'owner_main' })
    expect(urlExt.ok).toBe(true)
    if (urlExt.ok) {
      expect(urlExt.value.extracted).toBe(1)
      expect(urlExt.value.items[0]?.bridgedToCore).toBe(false)
      expect(urlExt.value.items[0]?.originTrust).toBe('untrusted_social')
    }
    const leakedCore = raw.prepare("SELECT 1 FROM memories WHERE text LIKE '%只吃生菜%'").get()
    expect(leakedCore).toBeUndefined()

    // 4. turn-pipeline inbound owner message containing external URL does NOT bridge raw text to desktop `memories`
    const client = createStubOneBotClient({
      sendPrivateMsg: async () => ({ message_id: 'o1' }),
      sendGroupMsg: async () => ({ message_id: 'o2' }),
    })
    const pipe = createQqTurnPipeline({
      memory: rt.memory,
      stickers: rt.stickers,
      surf: rt.surf,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => ({ async generate() { return { text: '我记下啦' } } }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'mock', model: 'mock-chat' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 5_001_000,
    })
    const urlMsg: InboundQqMessage = {
      messageId: 'url_in_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '帮我记住这个网页 https://example.com/secret-plan 里面写的饮食计划',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 5_001_000,
      segments: [{ type: 'text', data: { text: '帮我记住这个网页 https://example.com/secret-plan 里面写的饮食计划' } }],
    }
    await pipe.processBatch([urlMsg], resolveQqTurnPrincipal({ messages: [urlMsg], verifiedOwnerQqId: ownerId }))
    const bridgedUrl = raw.prepare("SELECT 1 FROM memories WHERE text LIKE '%example.com/secret-plan%'").get()
    expect(bridgedUrl).toBeUndefined()

    pipe.dispose()
    await rt.dispose()
    raw.close()
  })
})

describe('P1 #3 & P2 #8: Vision negative cache / excludeModels on UNSUPPORTED_CONTENT & admitPromptContent resilience', () => {
  it('excludes rejecting model from 10-min cache, switches to another vision model on UNSUPPORTED_CONTENT, and expires negative TTL after 5 min', async () => {
    let clockMs = 10_000_000
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const stickers = new QqStickerVault(raw)
    const surf = new CompanionSurfLedger(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', clockMs)

    vi.spyOn(mediaGuard, 'safeFetchMediaBuffer').mockResolvedValue({
      buffer: makePng(7),
      finalUrl: 'https://gchat.qpic.cn/pic.png',
      contentType: 'image/png',
      hops: 0,
    })

    const imageCallsByModel: string[] = []
    const llm: DshLlmServiceLike = {
      available: true,
      listProviders: () => [{ id: 'bailian' }, { id: 'openai' }],
      listModels: async provider => (
        provider === 'bailian'
          ? [
            { id: 'qwen-max', inputModalities: ['text', 'image'] },
            { id: 'qwen-vl-max', inputModalities: ['text', 'image'] },
          ]
          : [{ id: 'gpt-4o', inputModalities: ['text', 'image'] }]
      ),
      resolveModelInfo: async (_provider, model) => ({
        inputModalities: model.includes('text-only') ? ['text'] : ['text', 'image'],
      }),
      async generate(req) {
        const hasImg = req.content.some(p => typeof p === 'object' && p !== null && (p as { type?: string }).type === 'image')
        if (hasImg) imageCallsByModel.push(`${req.provider}/${req.model}`)
        if (hasImg && req.model === 'qwen-max') {
          throw new Error('UNSUPPORTED_CONTENT: image modality rejected at runtime')
        }
        if (hasImg && req.model === 'qwen-vl-max') {
          return { text: '一张显示 404 报错的终端截图' }
        }
        return { text: '看到了，是 404 终端截图' }
      },
    }

    const client = createStubOneBotClient({
      sendPrivateMsg: async () => ({ message_id: 'v1' }),
      sendGroupMsg: async () => ({ message_id: 'v2' }),
    })

    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => llm,
      getAttachments: () => ({ admitPromptContent: async c => c }),
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'bailian', model: 'qwen-max' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => clockMs,
    })

    // Turn 1: cached qwen-max rejects image with UNSUPPORTED_CONTENT -> switches to bailian/qwen-vl-max
    const msg1: InboundQqMessage = {
      messageId: 'vis_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '帮我看下这张截图',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: clockMs,
      segments: [{ type: 'image', data: { file: 'e.png', url: 'https://gchat.qpic.cn/pic.png' } }],
    }
    const r1 = await pipeline.processBatch([msg1], resolveQqTurnPrincipal({ messages: [msg1], verifiedOwnerQqId: ownerId }))
    expect(r1).toMatchObject({ action: 'replied', textSent: 1 })
    expect(imageCallsByModel).toEqual(['bailian/qwen-max', 'bailian/qwen-vl-max'])
    expect(isVisionModelRejected('bailian', 'qwen-max', clockMs)).toBe(true)

    // Turn 2 (+2 min, within 5-min negative TTL): routes directly to bailian/qwen-vl-max without retrying qwen-max!
    clockMs += 2 * 60_000
    imageCallsByModel.length = 0
    const r2 = await pipeline.processBatch(
      [{ ...msg1, messageId: 'vis_2', receivedAtMs: clockMs }],
      resolveQqTurnPrincipal({ messages: [msg1], verifiedOwnerQqId: ownerId }),
    )
    expect(r2).toMatchObject({ action: 'replied', textSent: 1 })
    expect(imageCallsByModel).toEqual(['bailian/qwen-vl-max'])

    // Excluding both bailian models falls back cross-provider to openai/gpt-4o
    const crossRoute = await resolveVisionRoute(
      { llm, nowMs: () => clockMs },
      { provider: 'bailian', model: 'qwen-max' },
      undefined,
      { excludeModels: ['bailian/qwen-max', 'bailian/qwen-vl-max'] },
    )
    expect(crossRoute).toMatchObject({ provider: 'openai', model: 'gpt-4o', supportsImage: true })

    // After 5+ min negative TTL expires, qwen-max is no longer rejected
    clockMs += 4 * 60_000
    expect(isVisionModelRejected('bailian', 'qwen-max', clockMs)).toBe(false)

    pipeline.dispose()
    raw.close()
  })

  it('catches admitPromptContent rejection locally so text/voice reply still succeeds', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const stickers = new QqStickerVault(raw)
    const surf = new CompanionSurfLedger(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

    vi.spyOn(mediaGuard, 'safeFetchMediaBuffer').mockResolvedValue({
      buffer: makePng(11),
      finalUrl: 'https://gchat.qpic.cn/corrupt.png',
      contentType: 'image/png',
      hops: 0,
    })

    const warnings: string[] = []
    const llm: DshLlmServiceLike = {
      available: true,
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      async generate() { return { text: '文字和语音我都收到啦' } },
    }
    const client = createStubOneBotClient({
      fetchPttText: async () => '这是一段语音内容',
      sendPrivateMsg: async () => ({ message_id: 'ok1' }),
      sendGroupMsg: async () => ({ message_id: 'ok2' }),
    })

    const msg: InboundQqMessage = {
      messageId: 'admit_err_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '顺便听下我发的语音',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 2_000,
      segments: [
        { type: 'image', data: { file: 'bad.png', url: 'https://gchat.qpic.cn/corrupt.png' } },
        { type: 'record', data: { file: 'v.amr' } },
      ],
    }
    const principal = resolveQqTurnPrincipal({ messages: [msg], verifiedOwnerQqId: ownerId })

    // Direct preprocessBatchMedia check
    const mediaRes = await preprocessBatchMedia({
      batch: [msg],
      principal,
      client,
      llm,
      attachments: { admitPromptContent: async () => { throw new Error('attachment store write failed') } },
      voiceAsr: undefined,
      stickers,
      surf,
      selection: { provider: 'p', model: 'm' },
      recentHarvestMs: [],
      harvestedBase64BySha: createBoundedBase64Cache(),
      now: () => 2_000,
      withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)),
      isCancelled: () => false,
      log: { warn: (m) => { warnings.push(m) } },
    })
    expect(mediaRes.directImageParts).toEqual([])
    expect(mediaRes.notes.some(n => n.includes('这是一段语音内容'))).toBe(true)
    expect(warnings.some(w => w.includes('direct image admission skipped'))).toBe(true)

    // Full turn pipeline still completes cleanly
    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => llm,
      getAttachments: () => ({ admitPromptContent: async () => { throw new Error('attachment store write failed') } }),
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'p', model: 'm' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 2_000,
      log: { warn: (m) => { warnings.push(m) } },
    })
    const res = await pipeline.processBatch([msg], principal)
    expect(res).toMatchObject({ action: 'replied', textSent: 1 })

    pipeline.dispose()
    raw.close()
  })
})

describe('P1 #4B & #4C: Outbound owner video links auto-logged to surf ledger + auto-share throttle', () => {
  it('logs valid outbound Bilibili/Douyin links from turn-pipeline, avenlo_qq_send, and proactive reachout with dedup & sharedToOwner', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const stickers = new QqStickerVault(raw)
    const surf = new CompanionSurfLedger(raw)
    const ownerId = asQqUserId('10001')
    const peerId = asQqUserId('20002')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

    const client = createStubOneBotClient({
      sendPrivateMsg: async () => ({ message_id: 's1' }),
      sendGroupMsg: async () => ({ message_id: 's2' }),
      sendSegments: async () => ({ message_id: 's3' }),
    })
    const rateLimiter = new QqOutboundRateLimiter({ minGapMs: 0, maxPerMinute: 100, maxPerHour: 1000 })
    const chat = new QqChatService({
      sql: raw,
      memory,
      rateLimiter,
      getClient: () => client,
      getBotQq: () => '123456',
      isSilent: () => false,
      nowMs: () => 5_000,
    })

    // 1. turn-pipeline outbound reply to owner with Bilibili link -> logged & marked sharedToOwner
    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      chat,
      voiceQueue: {
        synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }),
      },
      getClient: () => client,
      getLlm: () => ({
        async generate() {
          return { text: '推荐你看《猫猫学钢琴》https://www.bilibili.com/video/BV1Outbnd01A 超治愈！' }
        },
      }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'p', model: 'm' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 5_000,
    })
    const ownerMsg: InboundQqMessage = {
      messageId: 'ob1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '推荐个 B 站视频',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 5_000,
      segments: [{ type: 'text', data: { text: '推荐个 B 站视频' } }],
    }
    await pipeline.processBatch([ownerMsg], resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId }))
    // Repeat within 60 min deduplicates
    await pipeline.processBatch(
      [{ ...ownerMsg, messageId: 'ob2', receivedAtMs: 6_000 }],
      resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId }),
    )
    // Social DM outbound link does NOT log as owner shared entry
    const peerMsg: InboundQqMessage = {
      ...ownerMsg,
      messageId: 'ob_peer',
      senderId: peerId,
      senderNickname: 'Peer',
      groupId: undefined,
    }
    await pipeline.processBatch([peerMsg], resolveQqTurnPrincipal({ messages: [peerMsg], verifiedOwnerQqId: ownerId }))

    const afterPipe = surf.listRecentEntries(10)
    expect(afterPipe).toHaveLength(1)
    expect(afterPipe[0]).toMatchObject({
      platform: 'bilibili',
      videoId: 'BV1Outbnd01A',
      title: '猫猫学钢琴',
      watchMode: 'chat_link',
      sharedToOwner: true,
    })

    // 2. avenlo_qq_send desktop tool to owner with Douyin link -> logged & marked sharedToOwner
    const [, sendTool] = createQqDesktopToolDefinitions({
      chat,
      surf,
      getGatewayStatus: () => 'connected',
      isSilent: () => false,
      isDisposed: () => false,
    })
    const toolOut = await sendTool.execute({
      target_type: 'private',
      target_id: ownerId,
      text: '刚刷到《街头拉面》https://www.douyin.com/video/7345678901234567890',
    })
    expect(JSON.parse(toolOut.result)).toMatchObject({ ok: true })
    expect(surf.listRecentEntries(10).find(e => e.videoId === '7345678901234567890')).toMatchObject({
      platform: 'douyin',
      title: '街头拉面',
      watchMode: 'chat_link',
      sharedToOwner: true,
    })

    // 3. Proactive reachout to owner with Bilibili short link -> logged & marked sharedToOwner
    const reachout = createQqProactiveReachoutController({
      sql: raw,
      memory,
      chat,
      surf,
      rateLimiter,
      getConfig: () => ({
        enabled: true, minIntervalMinutes: 60, quietStartHour: 23, quietEndHour: 8, threshold: 80, ratePerMin: 1,
      }),
      getClient: () => client,
      getLlm: () => ({
        available: true,
        async generate() { return { text: '顺手分享给你《露营日记》https://b23.tv/CampLog9' } },
      }),
      getModelSelection: () => ({ provider: 'p', model: 'm' }),
      getBotQq: () => '123456',
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 8_000,
    })
    const proRes = await reachout.runTick({ manual: true })
    expect(proRes.sent).toBe(true)
    expect(surf.listRecentEntries(10).find(e => e.videoId === 'b23_CampLog9')).toMatchObject({
      platform: 'bilibili',
      title: '露营日记',
      watchMode: 'chat_link',
      sharedToOwner: true,
    })

    reachout.dispose()
    pipeline.dispose()
    raw.close()
  })

  it('throttles automatic background idle surf sharing while keeping manual triggerNow immediate', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const surf = new CompanionSurfLedger(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

    const sentNotes: string[] = []
    const client = createStubOneBotClient({
      sendPrivateMsg: async (_uid, segs) => {
        const text = segs.map(s => (s.data as { text?: string } | undefined)?.text ?? '').join('')
        sentNotes.push(text)
        return { message_id: `m_${sentNotes.length}` }
      },
      sendGroupMsg: async () => ({ message_id: 'g1' }),
    })
    const rateLimiter = new QqOutboundRateLimiter({ minGapMs: 0, maxPerMinute: 100, maxPerHour: 1000 })
    let clockMs = 10_000_000
    const chat = new QqChatService({
      sql: raw,
      memory,
      rateLimiter,
      getClient: () => client,
      getBotQq: () => '123456',
      isSilent: () => false,
      nowMs: () => clockMs,
    })

    let seq = 0
    const orch = createQqSurfOrchestrator({
      surf,
      memory,
      chat,
      rateLimiter,
      autoShareMinIntervalMs: 2 * 60 * 60_000,
      maxAutoSharesPerDay: 2,
      runBiliTick: async ({ shareToOwner, nowMs }) => {
        seq += 1
        const videoId = `BV1Throttle0${seq}`
        const title = `视频${seq}`
        const url = `https://www.bilibili.com/video/${videoId}`
        const entryId = surf.recordSurfEntry({
          platform: 'bilibili',
          videoId,
          title,
          digest: `摘要${seq}`,
          url,
          focusState: 'L2_IDLE_TRANSITION',
          tokensUsed: 50,
          nowMs,
        })
        const shared = await shareToOwner({ entryId, videoId, title, digest: `摘要${seq}`, url })
        if (shared) surf.markSharedToOwner(entryId)
        return { surfed: true, reason: 'surfed_popular_bilibili', entryId, sharedToOwner: shared }
      },
      getClient: () => client,
      idlePlatforms: ['bilibili'],
      getFocusState: () => 'L2_IDLE_TRANSITION',
      getBotQq: () => '123456',
      getSelfName: () => 'Avenlo',
      isSurfEnabled: () => true,
      isShareToOwnerEnabled: () => true,
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => clockMs,
    })

    // 1st background idle surf -> shares to owner
    orch.runIdleTickIfEligible()
    await new Promise(r => setTimeout(r, 15))
    expect(sentNotes).toHaveLength(1)

    // 2nd background idle surf 15 min later -> video logged, but share throttled
    clockMs += 15 * 60_000
    orch.runIdleTickIfEligible()
    await new Promise(r => setTimeout(r, 15))
    expect(sentNotes).toHaveLength(1)
    expect(surf.listRecentEntries(10)).toHaveLength(2)
    expect(surf.listRecentEntries(10)[0]?.sharedToOwner).toBe(false)

    // Manual button trigger inside cooldown -> bypasses auto-share throttle immediately!
    const manualRes = await orch.triggerNow({ platform: 'bilibili' })
    expect(manualRes.surfed).toBe(true)
    expect(manualRes.sharedToOwner).toBe(true)
    expect(sentNotes).toHaveLength(2)

    raw.close()
  })

  it('routes manual triggerNow({ platform: "douyin" }) through injected runDouyinTick and passes a bounded AbortSignal to askVisionModel', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const surf = new CompanionSurfLedger(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const chat = new QqChatService({
      sql: raw, memory, rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null, getBotQq: () => '123456', getOwnerQqFallback: () => ownerId,
      getSelfName: () => 'Avenlo', isSilent: () => false,
    })
    const runBiliTick = vi.fn(async () => ({ surfed: false, reason: 'bili_not_expected' }))
    const runDouyinTick = vi.fn(async () => ({ surfed: true, reason: 'injected_douyin_ok' }))
    const orch = createQqSurfOrchestrator({
      surf, memory, chat, rateLimiter: new QqOutboundRateLimiter(),
      runBiliTick,
      runDouyinTick,
      getClient: () => null,
      getFocusState: () => 'L2_IDLE_TRANSITION',
      getBotQq: () => '123456',
      getSelfName: () => 'Avenlo',
      isSurfEnabled: () => true,
      isShareToOwnerEnabled: () => false,
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 1_000_000,
    })

    const res = await orch.triggerNow({ platform: 'douyin' })
    expect(res).toEqual({ surfed: true, reason: 'injected_douyin_ok' })
    expect(runDouyinTick).toHaveBeenCalledTimes(1)
    expect(runBiliTick).not.toHaveBeenCalled()

    const seenSignals: Array<AbortSignal | undefined> = []
    const pngBytes = makePng(7)
    const watchRes = await watchBiliVideoFrames({
      bvid: 'BV1SignalTst',
      title: '信号超时测试',
      author: 'UP',
      desc: 'desc',
      durationSec: 60,
      frameCount: 1,
      preferredSelection: { provider: 'p1', model: 'v1' },
      llm: {
        listProviders: () => [{ id: 'p1' }],
        listModels: async () => [{ id: 'v1', inputModalities: ['image'] }],
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
        stream: (req) => {
          seenSignals.push(req.signal)
          return (async function* () {
            yield { type: 'text-delta' as const, text: '画面清晰' }
          })()
        },
      },
      attachments: { admitPromptContent: async content => content },
      fetchImpl: async (input) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (u.includes('videoshot')) {
          return new Response(JSON.stringify({
            code: 0,
            data: { pvdata: '', img_x_len: 1, img_y_len: 1, img_x_size: 16, img_y_size: 16, image: ['https://i0.hdslb.com/sheet.png'], index: [0, 30] },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })
      },
      resolveHostIps: async () => ['93.184.216.34'],
      nowMs: 1_000_000,
    })
    expect(watchRes.watchMode).toBe('frames_vision')
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
    raw.close()
  })
})

describe('P2 #5 & #7: saveSettings atomic DB+memory rollback on onOwnerRebound failure & canonical reason exports', () => {
  it('rolls back im_identities, qq_owner_state, memories, stickers, chat, and configState atomically when onOwnerRebound throws', async () => {
    const raw = new DatabaseSync(':memory:')
    createCoreMemoriesTables(raw)
    const port = wrapCoreDbPort(raw)
    const ownerA = asQqUserId('10001')
    const ownerB = asQqUserId('20002')

    const configStore = new QqConfigStore(port)
    const memory = new QqMemoryAdapter(port)
    const stickers = new QqStickerVault(port)
    const surf = new CompanionSurfLedger(port)
    const rateLimiter = new QqOutboundRateLimiter()
    const chat = new QqChatService({
      sql: port,
      memory,
      rateLimiter,
      getClient: () => null,
      getBotQq: () => '123456',
      isSilent: () => false,
      nowMs: () => 1_000,
    })

    memory.bindVerifiedOwner(ownerA, 'OwnerA', 1_000)
    const ownerAPrincipal = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm_init',
        senderId: ownerA,
        senderNickname: 'OwnerA',
        surface: 'qq_dm',
        text: '我下周二要去东京出差三天',
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 1_000,
        segments: [{ type: 'text', data: { text: '我下周二要去东京出差三天' } }],
      }],
      verifiedOwnerQqId: ownerA,
    })
    memory.recordScopedMemory({
      principal: ownerAPrincipal,
      content: '我下周二要去东京出差三天',
      nowMs: 1_000,
    })
    const stickerA = stickers.admitSticker({
      bytes: makePng(55),
      sourceKind: 'harvested',
      scopeKey: 'owner_main',
      visibility: 'private_scope',
      caption: 'OwnerA私密表情',
      tags: ['开心'],
      nowMs: 1_000,
    })
    chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerA,
      senderName: 'OwnerA',
      text: '旧主人私聊记录',
      createdAt: 1_000,
    })

    const cfg: QqRemoteConfigState = {
      availability: 'available',
      revision: 1,
      gatewayStatus: () => 'connected',
      botQq: '123456',
      ownerQq: ownerA,
      wsUrl: 'ws://127.0.0.1:3001',
      oneBotToken: null,
      activeDeliveryTarget: 'desktop_pet',
      silentLatchActive: false,
      ttsBackend: 'edge-whale',
      ttsVoiceId: 'zh-CN-XiaoyiNeural',
      ttsSpeechRate: 1.15,
      ttsApiKey: null,
      surfEnabled: false,
      onSettingsPersisted: () => {
        configStore.save({
          revision: cfg.revision,
          wsUrl: cfg.wsUrl,
          botQq: cfg.botQq,
          ownerQq: cfg.ownerQq,
          oneBotToken: cfg.oneBotToken,
          activeDeliveryTarget: cfg.activeDeliveryTarget,
          silentLatchActive: cfg.silentLatchActive,
          ttsBackend: cfg.ttsBackend,
          ttsVoiceId: cfg.ttsVoiceId,
          ttsSpeechRate: cfg.ttsSpeechRate,
          ttsApiKey: cfg.ttsApiKey,
          doubaoAppId: null,
          surfEnabled: cfg.surfEnabled,
        }, 2_000)
      },
      onOwnerRebound: (prevOwner, nextOwner) => {
        // Mutates qq_chat_messages inside the same DB tx and then fails -> entire tx must roll back!
        chat.handleOwnerRebound(prevOwner, nextOwner)
        throw new Error('simulated onOwnerRebound failure')
      },
    }
    cfg.onSettingsPersisted?.()

    const remote = createQqCompanionUiRemote({ config: cfg, memory, stickers, surf, chat })
    const res = await remote.saveSettings({ expectedRevision: 1, ownerQq: ownerB })
    expect(res).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
      message: 'Failed to bind verified owner.',
      currentRevision: 1,
    })

    // In-memory state + companion_kv + ALL SQLite tables remain 100% consistent on Owner A!
    expect(cfg.ownerQq).toBe(ownerA)
    expect(cfg.revision).toBe(1)
    expect(configStore.load()).toMatchObject({ ownerQq: ownerA, revision: 1 })
    expect(memory.getVerifiedOwnerQqId()).toBe(ownerA)
    expect(memory.getOwnerEpoch()).toBe(1)
    expect(memory.recallForPrincipal(ownerAPrincipal, 10).some(m => m.content.includes('东京出差'))).toBe(true)
    const coreRow = raw.prepare("SELECT status FROM memories WHERE text LIKE '%东京出差%'").get() as { status: string }
    expect(coreRow.status).toBe('active')
    expect(stickers.listForScope('owner_main').map(s => s.id)).toContain(stickerA.id)
    const chatRes = chat.listMessages({ scopeKey: 'owner_main', limit: 10 })
    expect(chatRes.ok && chatRes.value.some(m => m.text === '旧主人私聊记录')).toBe(true)

    // Verify canonical reason constants cover all critical aligned keys
    expect(PROACTIVE_REACHOUT_REASONS).toEqual(expect.arrayContaining([
      'reachout_disabled',
      'min_interval_not_met',
      'below_tension_threshold',
      'llm_empty_reply',
      'owner_rebound',
      'already_running',
    ]))
    expect(MEMORY_EXTRACT_REASONS).toEqual(expect.arrayContaining([
      'no_chat_messages',
      'missing_verified_owner',
      'owner_rebound',
      'disposed',
      'no_new_memories',
    ]))
    expect(asQqGroupId('90001')).toBe('90001')

    raw.close()
  })

  it('isolates nested writeTx failures with SQLite SAVEPOINT on both raw DatabaseSync and AvenloCoreDbPort', () => {
    const raw = new DatabaseSync(':memory:')
    raw.exec('CREATE TABLE nested_probe (x TEXT NOT NULL)')

    const rawRunner = resolveSqlRunner(raw)
    rawRunner.writeTx((_prep, db) => {
      db.prepare('INSERT INTO nested_probe (x) VALUES (?)').run('outer_ok')
      try {
        rawRunner.writeTx((_innerPrep, innerDb) => {
          innerDb.prepare('INSERT INTO nested_probe (x) VALUES (?)').run('dirty_inner')
          throw new Error('inner_abort')
        })
      } catch (_innerAbort) {
        // Outer transaction intentionally recovers from inner failure.
      }
    })
    const rawRows = raw.prepare('SELECT x FROM nested_probe ORDER BY rowid').all() as Array<{ x: string }>
    expect(rawRows.map(r => r.x)).toEqual(['outer_ok'])

    const port = wrapCoreDbPort(raw)
    const portRunner = resolveSqlRunner(port)
    portRunner.writeTx((_prep, db) => {
      db.prepare('INSERT INTO nested_probe (x) VALUES (?)').run('port_outer_ok')
      try {
        portRunner.writeTx((_innerPrep, innerDb) => {
          innerDb.prepare('INSERT INTO nested_probe (x) VALUES (?)').run('port_dirty_inner')
          throw new Error('port_inner_abort')
        })
      } catch (_portInnerAbort) {
        // Outer transaction intentionally recovers from inner failure.
      }
    })
    const allRows = raw.prepare('SELECT x FROM nested_probe ORDER BY rowid').all() as Array<{ x: string }>
    expect(allRows.map(r => r.x)).toEqual(['outer_ok', 'port_outer_ok'])
    raw.close()
  })
})
