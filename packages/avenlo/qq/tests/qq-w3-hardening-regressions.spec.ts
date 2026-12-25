import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  BiliQrLoginService,
  clearBiliWbiKeyCache,
  CompanionSurfLedger,
  createAvenloQqRuntime,
  createBoundedBase64Cache,
  createQqCompanionUiRemote,
  createQqTurnPipeline,
  fetchVideoLinkDigest,
  isNapcatProcessMetadata,
  NEVER_RANDOM,
  pickForReply,
  preprocessBatchMedia,
  QqChatService,
  QqConfigStore,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveDouyinViaOffscreenDriver,
  resolveQqTurnPrincipal,
  type DshHostContextLike,
  type InboundQqMessage,
  type QqRemoteConfigState,
  type SqlDatabaseLike,
  type WebSocketLike,
} from '../src/index.ts'
import {
  isEligibleDesktopRootAgent,
  listEligibleDesktopRoots,
  type StructuralBridgeAgent,
} from '../src/qq-agent-bridge-helpers.ts'

function createMemDb(): { readonly raw: DatabaseSync; readonly db: SqlDatabaseLike } {
  const raw = new DatabaseSync(':memory:')
  return { raw, db: raw }
}

function makePng(seed: number, width = 64, height = 64): Buffer {
  const buf = Buffer.alloc(36)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf.writeUInt32BE(seed, 28)
  return buf
}

function jsonResponse(body: unknown, status = 200, setCookies?: readonly string[]): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (setCookies) {
    for (const cookie of setCookies) headers.append('set-cookie', cookie)
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function createStubClient(overrides: {
  readonly getMessage?: QqOneBotClient['getMessage']
  readonly fetchPttText?: QqOneBotClient['fetchPttText']
  readonly getRecord?: QqOneBotClient['getRecord']
  readonly sendGroupMsg?: QqOneBotClient['sendGroupMsg']
  readonly sendPrivateMsg?: QqOneBotClient['sendPrivateMsg']
}): QqOneBotClient {
  class StubClient extends QqOneBotClient {
    override get status(): 'connected' {
      return 'connected'
    }
    override async getMessage(messageId: string, signal?: AbortSignal): ReturnType<QqOneBotClient['getMessage']> {
      return overrides.getMessage ? overrides.getMessage(messageId, signal) : null
    }
    override async fetchPttText(messageId: string, signal?: AbortSignal): ReturnType<QqOneBotClient['fetchPttText']> {
      return overrides.fetchPttText ? overrides.fetchPttText(messageId, signal) : null
    }
    override async getRecord(
      file: string,
      outFormat?: 'wav' | 'mp3',
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['getRecord']> {
      return overrides.getRecord ? overrides.getRecord(file, outFormat, signal) : null
    }
    override async sendGroupMsg(
      groupId: string,
      message: readonly Record<string, unknown>[],
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['sendGroupMsg']> {
      return overrides.sendGroupMsg ? overrides.sendGroupMsg(groupId, message, signal) : { message_id: 'g_ok' }
    }
    override async sendPrivateMsg(
      userId: string,
      message: readonly Record<string, unknown>[],
      signal?: AbortSignal,
    ): ReturnType<QqOneBotClient['sendPrivateMsg']> {
      return overrides.sendPrivateMsg ? overrides.sendPrivateMsg(userId, message, signal) : { message_id: 'p_ok' }
    }
  }
  return new StubClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '99999' })
}

describe('W3 P0/P1 QQ hardening regressions', () => {
  afterEach(() => {
    clearBiliWbiKeyCache()
    vi.restoreAllMocks()
  })

  it('P0 #1: startup owner rebind atomically archives prior owner_main chat history & contact cache and promotes new owner pre-bind history', () => {
    const { raw, db } = createMemDb()
    try {
      const ctx: DshHostContextLike = { avenloCoreDb: db }
      const ownerA = '10001'
      const ownerB = '20002'

      // First boot bound to Owner A
      const rt1 = createAvenloQqRuntime(ctx, { ownerQqId: ownerA }, { nowMs: () => 1_000 })
      rt1.chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'in',
        senderId: ownerA,
        senderName: 'OwnerA',
        text: '旧主人明文机密消息',
        createdAt: 1_100,
      })
      rt1.chat.recordMessage({
        scopeKey: `social_dm:qq:${ownerB}`,
        direction: 'in',
        senderId: ownerB,
        senderName: 'OwnerB',
        text: '新主人绑定前私聊',
        createdAt: 1_200,
      })
      raw.prepare(
        `INSERT INTO qq_contacts_cache (scope_key, target_type, target_id, display_name, synced_at)
         VALUES ('owner_main', 'private', ?, 'OwnerA', 1100)`,
      ).run(ownerA)
      raw.prepare(
        `INSERT INTO qq_contacts_cache (scope_key, target_type, target_id, display_name, synced_at)
         VALUES (?, 'private', ?, 'OwnerB', 1200)`,
      ).run(`social_dm:qq:${ownerB}`, ownerB)
      rt1.dispose()

      // Second boot starts with Owner B in config (prior DB still had Owner A bound)
      const rt2 = createAvenloQqRuntime(ctx, { ownerQqId: ownerB }, { nowMs: () => 2_000 })
      expect(rt2.memory.getVerifiedOwnerQqId()).toBe(ownerB)

      const ownerBMessages = rt2.chat.listMessages({ scopeKey: 'owner_main', limit: 20 })
      expect(ownerBMessages.ok).toBe(true)
      if (ownerBMessages.ok) {
        expect(ownerBMessages.value.map(m => m.text)).toEqual(['新主人绑定前私聊'])
        expect(ownerBMessages.value.some(m => m.text.includes('旧主人明文机密消息'))).toBe(false)
      }

      const archivedRow = raw.prepare(
        "SELECT scope_key FROM qq_chat_messages WHERE text = '旧主人明文机密消息'",
      ).get() as { scope_key: string } | undefined
      expect(archivedRow?.scope_key).toMatch(/^archived_owner:qq:10001:/u)

      const ownerCache = raw.prepare(
        "SELECT target_id, display_name FROM qq_contacts_cache WHERE scope_key = 'owner_main'",
      ).get() as { target_id: string; display_name: string } | undefined
      expect(ownerCache).toEqual({ target_id: ownerB, display_name: 'OwnerB' })
      rt2.dispose()

      // Third boot with the SAME owner (Owner B) must preserve Owner B's owner_main messages
      const rt3 = createAvenloQqRuntime(ctx, { ownerQqId: ownerB }, { nowMs: () => 3_000 })
      const stillPresent = rt3.chat.listMessages({ scopeKey: 'owner_main', limit: 20 })
      expect(stillPresent.ok && stillPresent.value.map(m => m.text)).toEqual(['新主人绑定前私聊'])
      rt3.dispose()
    } finally {
      raw.close()
    }
  })

  it('P0 #1b: runtime saveSettings only triggers post-commit side effects after bindVerifiedOwner commits', async () => {
    const { raw, db } = createMemDb()
    try {
      const configStore = new QqConfigStore(db)
      const memory = new QqMemoryAdapter(db)
      const stickers = new QqStickerVault(db)
      const surf = new CompanionSurfLedger(db)
      const rateLimiter = new QqOutboundRateLimiter({ nowMs: () => 1_000 })
      const chat = new QqChatService({
        sql: db,
        memory,
        rateLimiter,
        getClient: () => null,
        getBotQq: () => '99999',
        isSilent: () => false,
        nowMs: () => 1_000,
      })
      const ownerA = asQqUserId('10001')
      const ownerB = asQqUserId('20002')
      memory.bindVerifiedOwner(ownerA, 'OwnerA', 1_000)
      chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'in',
        senderId: ownerA,
        senderName: 'OwnerA',
        text: 'OwnerA private',
        createdAt: 1_000,
      })

      let shouldFailTx = true
      const committedCalls: Array<{ prev: string; next: string }> = []
      const cfg: QqRemoteConfigState = {
        availability: 'available',
        revision: 1,
        gatewayStatus: () => 'connected',
        botQq: '99999',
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
          }, 1_500)
        },
        onOwnerRebound: (prevOwner, nextOwner, prepare) => {
          if (prepare) chat.handleOwnerReboundInTx(prepare, prevOwner, nextOwner, 1_500)
          else chat.handleOwnerRebound(prevOwner, nextOwner)
          if (shouldFailTx) throw new Error('simulated tx failure')
        },
        onOwnerReboundCommitted: (prevOwner, nextOwner) => {
          committedCalls.push({ prev: prevOwner, next: nextOwner })
        },
      }
      cfg.onSettingsPersisted?.()

      const remote = createQqCompanionUiRemote({ config: cfg, memory, stickers, surf, chat, nowMs: () => 2_000 })
      const failed = await remote.saveSettings({ expectedRevision: 1, ownerQq: ownerB })
      expect(failed).toEqual({
        ok: false,
        code: 'UNAVAILABLE',
        message: 'Failed to bind verified owner.',
        currentRevision: 1,
      })
      // Non-DB side effects MUST NOT fire when transaction rolled back
      expect(committedCalls).toEqual([])
      expect(memory.getVerifiedOwnerQqId()).toBe(ownerA)
      const afterRollback = chat.listMessages({ scopeKey: 'owner_main', limit: 10 })
      expect(afterRollback.ok && afterRollback.value.map(m => m.text)).toEqual(['OwnerA private'])

      // Now let transaction succeed -> post-commit hook fires exactly once and owner_main is archived
      shouldFailTx = false
      const succeeded = await remote.saveSettings({ expectedRevision: 1, ownerQq: ownerB })
      expect(succeeded.ok).toBe(true)
      expect(committedCalls).toEqual([{ prev: ownerA, next: ownerB }])
      expect(memory.getVerifiedOwnerQqId()).toBe(ownerB)
      const afterCommit = chat.listMessages({ scopeKey: 'owner_main', limit: 10 })
      expect(afterCommit.ok && afterCommit.value).toEqual([])
    } finally {
      raw.close()
    }
  })

  it('P1 #2: cross-scope SHA-256 sticker collision cannot overwrite or leak owner_main private metadata while manual UI upload still upgrades', async () => {
    const { raw, db } = createMemDb()
    try {
      const vault = new QqStickerVault(db)
      const surf = new CompanionSurfLedger(db)
      const png = makePng(777)

      const ownerRow = vault.admitSticker({
        bytes: png,
        sourceKind: 'harvested',
        scopeKey: 'owner_main',
        visibility: 'private_scope',
        caption: '主人私密暗号',
        tags: ['私密'],
        noRandom: false,
        nowMs: 1_000,
      })
      expect(ownerRow.scope_key).toBe('owner_main')

      // Stranger DM and group try to overwrite caption, tags, no_random, visibility, and last_used_at_ms
      const dmCollision = vault.admitSticker({
        bytes: png,
        sourceKind: 'harvested',
        scopeKey: 'social_dm:qq:55555',
        visibility: 'shared',
        caption: '路人覆盖标题',
        tags: ['恶意标签', NEVER_RANDOM],
        noRandom: true,
        nowMs: 5_000,
      })
      // Returned collision payload MUST NOT leak owner_main private caption/tags/id/scope
      expect(dmCollision.id).toBe(0)
      expect(dmCollision.scope_key).toBe('')
      expect(dmCollision.caption).not.toContain('主人私密暗号')
      expect(dmCollision.tags_json).not.toContain('私密')
      expect(dmCollision.visibility).toBe('private_scope')

      // Persisted owner_main row MUST keep its original private metadata untouched
      const ownerPersisted = vault.getById(ownerRow.id)
      expect(ownerPersisted).not.toBeNull()
      expect(ownerPersisted?.scope_key).toBe('owner_main')
      expect(ownerPersisted?.caption).toBe('主人私密暗号')
      expect(JSON.parse(ownerPersisted?.tags_json ?? '[]')).toEqual(['私密'])
      expect(ownerPersisted?.no_random).toBe(0)
      expect(ownerPersisted?.visibility).toBe('private_scope')
      expect(ownerPersisted?.last_used_at_ms).toBe(1_000)
      expect(ownerPersisted?.extra_scope_keys).toEqual(['owner_main'])

      // Foreign scope MUST NOT be linked in qq_sticker_scopes or exposed via listForScope / pickForReply
      const dmScopeRows = vault.listForScope('social_dm:qq:55555')
      expect(dmScopeRows).toEqual([])
      expect(pickForReply(dmScopeRows, { scopeKey: 'social_dm:qq:55555', query: '私密', seed: 1 })).toBeNull()
      expect(pickForReply(vault.listAll(), { scopeKey: 'social_dm:qq:55555', query: '私密', seed: 1 })).toBeNull()
      expect(pickForReply(vault.listAll(), { scopeKey: 'social_dm:qq:55555', seed: 1 })).toBeNull()
      expect(pickForReply(vault.listForScope('owner_main'), { scopeKey: 'owner_main', query: '私密', seed: 1 })?.id).toBe(ownerRow.id)

      // Stranger media preprocessing must NOT leak owner_main private caption into stranger prompt notes
      const strangerPrincipal = resolveQqTurnPrincipal({
        messages: [{
          messageId: 'stranger-sticker-1',
          surface: 'qq_dm',
          senderId: asQqUserId('66666'),
          senderNickname: 'Stranger',
          text: '',
          segments: [{
            type: 'image',
            data: { url: 'https://gchat.qpic.cn/gchatpic_new/0/0/0?term=2', file: 'stranger-sticker.png', sub_type: 1, summary: '路人自发图' },
          }],
          isMentionBot: true,
          isReplyToBot: false,
          receivedAtMs: 6_000,
        }],
        verifiedOwnerQqId: asQqUserId('10001'),
      })
      const media = await preprocessBatchMedia({
        batch: [{
          messageId: 'stranger-sticker-1',
          surface: 'qq_dm',
          senderId: asQqUserId('66666'),
          senderNickname: 'Stranger',
          text: '',
          segments: [{
            type: 'image',
            data: { url: 'https://gchat.qpic.cn/gchatpic_new/0/0/0?term=2', file: 'stranger-sticker.png', sub_type: 1, summary: '路人自发图' },
          }],
          isMentionBot: true,
          isReplyToBot: false,
          receivedAtMs: 6_000,
        }],
        principal: strangerPrincipal,
        client: null,
        llm: undefined,
        attachments: undefined,
        voiceAsr: undefined,
        stickers: vault,
        surf,
        selection: { provider: 'p', model: 'm' },
        recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(),
        now: () => 6_000,
        withTimeout: (_ms, fn) => fn(new AbortController().signal),
        isCancelled: () => false,
        resolveHostIps: async () => ['113.96.232.215'],
        fetchImpl: async () => new Response(new Uint8Array(png), { status: 200 }),
      })
      expect(media.notes.join('\n')).toContain('路人自发图')
      expect(media.notes.join('\n')).not.toContain('主人私密暗号')
      expect(vault.listForScope(strangerPrincipal.scopeKey)).toEqual([])
      expect(pickForReply(vault.listAll(), { scopeKey: strangerPrincipal.scopeKey, query: '私密', seed: 1 })).toBeNull()

      // Owner's explicit manual UI upload (sourceKind='manual', scopeKey='') still upgrades metadata
      const manualUpgrade = vault.admitSticker({
        bytes: png,
        sourceKind: 'manual',
        scopeKey: '',
        visibility: 'shared',
        caption: '主人主动公开表情',
        tags: ['通用'],
        nowMs: 9_000,
      })
      expect(manualUpgrade.source_kind).toBe('manual')
      expect(manualUpgrade.visibility).toBe('shared')
      expect(manualUpgrade.caption).toBe('主人主动公开表情')
      expect(JSON.parse(manualUpgrade.tags_json)).toEqual(['通用'])
      expect(manualUpgrade.last_used_at_ms).toBe(9_000)
    } finally {
      raw.close()
    }
  })

  it('P1 #3: Bilibili QR re-login never merges prior account cookies/uname across accounts and requires fresh SESSDATA', async () => {
    const { raw, db } = createMemDb()
    try {
      type Scenario = 'accountA' | 'accountB_sparse' | 'accountC_no_sessdata' | 'accountA_relogin'
      let scenario: Scenario = 'accountA'
      const navCookiesSeen: string[] = []

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        if (url.includes('/qrcode/poll')) {
          if (scenario === 'accountA') {
            return jsonResponse(
              {
                code: 0,
                data: {
                  code: 0,
                  message: '',
                  url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=111111&DedeUserID__ckMd5=md5_A&bili_jct=csrf_A',
                },
              },
              200,
              ['SESSDATA=sess_A; Path=/', 'buvid3=b3_A; Path=/', 'buvid4=b4_A; Path=/'],
            )
          }
          if (scenario === 'accountB_sparse') {
            return jsonResponse(
              {
                code: 0,
                data: {
                  code: 0,
                  message: '',
                  url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=222222',
                },
              },
              200,
              ['SESSDATA=sess_B; Path=/'],
            )
          }
          if (scenario === 'accountC_no_sessdata') {
            return jsonResponse(
              {
                code: 0,
                data: {
                  code: 0,
                  message: '',
                  url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=333333&bili_jct=csrf_C',
                },
              },
              200,
            )
          }
          return jsonResponse(
            {
              code: 0,
              data: {
                code: 0,
                message: '',
                url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=111111',
              },
            },
            200,
            ['SESSDATA=sess_A2; Path=/'],
          )
        }
        if (url.includes('/x/web-interface/nav')) {
          const hdrs = new Headers(init?.headers)
          navCookiesSeen.push(hdrs.get('cookie') ?? '')
          if (scenario === 'accountA') return jsonResponse({ code: 0, data: { uname: 'Alice', mid: 111111 } })
          if (scenario === 'accountB_sparse') return jsonResponse({ code: -101, message: 'nav unavailable' })
          return jsonResponse({ code: 0, data: { uname: 'AliceRefreshed', mid: 111111 } })
        }
        return jsonResponse({ code: -404 }, 404)
      }

      const bili = new BiliQrLoginService(db, { fetchImpl, nowMs: () => 1_700_000_000_000 })

      // 1. Login Account A
      expect(await bili.pollQr('qr-1')).toMatchObject({ ok: true, phase: 'ok' })
      expect(bili.loadAuth()).toMatchObject({
        SESSDATA: 'sess_A',
        bili_jct: 'csrf_A',
        buvid3: 'b3_A',
        buvid4: 'b4_A',
        DedeUserID: '111111',
        DedeUserID__ckMd5: 'md5_A',
        uname: 'Alice',
      })

      // 2. Re-login SAME account retains device cookies buvid3/buvid4 but drops old bili_jct and uses fresh SESSDATA
      scenario = 'accountA_relogin'
      expect(await bili.pollQr('qr-2')).toMatchObject({ ok: true, phase: 'ok' })
      expect(bili.loadAuth()).toMatchObject({
        SESSDATA: 'sess_A2',
        bili_jct: '',
        buvid3: 'b3_A',
        buvid4: 'b4_A',
        DedeUserID: '111111',
        DedeUserID__ckMd5: '',
        uname: 'AliceRefreshed',
      })

      // 3. Switch to Account B without bili_jct/buvid3/buvid4 and failing /nav -> ZERO fields leaked from Account A
      scenario = 'accountB_sparse'
      expect(await bili.pollQr('qr-3')).toMatchObject({ ok: true, phase: 'ok' })
      const authB = bili.loadAuth()
      expect(authB).toMatchObject({
        SESSDATA: 'sess_B',
        bili_jct: '',
        buvid3: '',
        buvid4: '',
        DedeUserID: '222222',
        DedeUserID__ckMd5: '',
        uname: '',
      })
      const cookieB = bili.getCookieHeader() ?? ''
      expect(cookieB).toContain('SESSDATA=sess_B')
      expect(cookieB).not.toContain('sess_A')
      expect(cookieB).not.toContain('csrf_A')
      expect(cookieB).not.toContain('b3_A')
      expect(cookieB).not.toContain('b4_A')
      expect(cookieB).not.toContain('111111')
      // /nav probe for Account B also never sent Account A's cookies
      expect(navCookiesSeen[navCookiesSeen.length - 1]).not.toContain('b3_A')
      expect(navCookiesSeen[navCookiesSeen.length - 1]).not.toContain('sess_A')

      // 4. Account C missing SESSDATA fails closed and never reuses Account B's SESSDATA
      scenario = 'accountC_no_sessdata'
      const missingRes = await bili.pollQr('qr-4')
      expect(missingRes.ok).toBe(false)
      expect(bili.loadAuth()?.DedeUserID).toBe('222222')
      expect(bili.loadAuth()?.SESSDATA).toBe('sess_B')
    } finally {
      raw.close()
    }
  })

  it('P1 #4: partial multi-bubble and voice fallback send failure preserves outbound history, cooldown, daily cap, near-dup suppression, and video link log', async () => {
    const { raw, db } = createMemDb()
    try {
      let currentMs = Date.UTC(2025, 0, 15, 8, 0, 0)
      const memory = new QqMemoryAdapter(db)
      const stickers = new QqStickerVault(db)
      const surf = new CompanionSurfLedger(db)
      const rateLimiter = new QqOutboundRateLimiter({ nowMs: () => currentMs })
      const ownerId = asQqUserId('10001')
      memory.bindVerifiedOwner(ownerId, 'Owner', currentMs)

      let llmReplyText = '第一条很长的群聊吐槽内容在这里 ||| 第二条发送失败的群聊气泡'
      const groupSendBehavior = async (idx: number): Promise<{ message_id: string }> => {
        if (idx % 2 === 0) throw new Error('WS_DISCONNECTED_ON_BUBBLE_2')
        return { message_id: `g_${idx}` }
      }
      let groupSendCount = 0
      let privateSendCount = 0
      let privateSendBehavior: (callIndex: number) => Promise<{ message_id: string }> = async () => ({ message_id: 'p_ok' })

      const client = createStubClient({
        sendGroupMsg: async () => {
          groupSendCount += 1
          return groupSendBehavior(groupSendCount)
        },
        sendPrivateMsg: async () => {
          privateSendCount += 1
          return privateSendBehavior(privateSendCount)
        },
      })
      const chat = new QqChatService({
        sql: db,
        memory,
        rateLimiter,
        getClient: () => client,
        getBotQq: () => '99999',
        isSilent: () => false,
        nowMs: () => currentMs,
      })

      const pipeline = createQqTurnPipeline({
        memory,
        stickers,
        surf,
        chat,
        voiceQueue: {
          synthesizeReply: async () => ({
            ok: true,
            silkBase64Uri: 'base64://UklGRg==',
            audioFormat: 'wav',
            durationMs: 500,
            cacheHit: false,
            textOnlyBlocks: [],
            stickerQueries: [],
          }),
        },
        getClient: () => client,
        getLlm: () => ({
          async prepareCall() {
            return {
              config: {},
              async *streamEphemeral() {
                yield { type: 'text-delta', text: llmReplyText }
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
              async *stream() {
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
            }
          },
        }),
        getAttachments: () => undefined,
        getVoiceAsr: () => undefined,
        getFocusState: () => 'L2_IDLE_TRANSITION',
        getModelSelection: () => ({ provider: 'p', model: 'm' }),
        getBehaviorConfig: () => ({
          autoReplyEnabled: true,
          groupReplyMode: 'smart',
          voiceReplyMode: 'balanced',
          allowStrangerPrivate: true,
          pokeBackEnabled: true,
          biliShareToOwnerEnabled: true,
          bubbleHumanizeEnabled: false,
        }),
        isSilent: () => false,
        isDisposed: () => false,
        nowMs: () => currentMs,
      })

      const groupId = asQqGroupId('888001')
      const makeGroupMsg = (id: string, text: string, isMentionBot = false): InboundQqMessage => ({
        messageId: id,
        surface: 'qq_group',
        groupId,
        senderId: asQqUserId('30001'),
        senderNickname: 'Alice',
        text,
        segments: [{ type: 'text', data: { text } }],
        isMentionBot,
        isReplyToBot: false,
        receivedAtMs: currentMs,
      })

      // 1. Ambient group turn: bubble 1 succeeds, bubble 2 throws -> must NOT reject & must record bookkeeping!
      const m1 = makeGroupMsg('gm_1', 'avenlo 你们觉得这个 ai bug 怎么修啊？')
      const p1 = resolveQqTurnPrincipal({ messages: [m1], verifiedOwnerQqId: ownerId })
      const r1 = await pipeline.processBatch([m1], p1)
      expect(r1).toMatchObject({ action: 'replied', textSent: 1 })

      const groupMsgs = chat.listMessages({ scopeKey: `social_group:qq:${groupId}`, limit: 10 })
      expect(groupMsgs.ok).toBe(true)
      if (groupMsgs.ok) {
        const outs = groupMsgs.value.filter(m => m.direction === 'out')
        expect(outs).toHaveLength(1)
        expect(outs[0]?.text).toBe('第一条很长的群聊吐槽内容在这里')
      }
      const groupMems = memory.recallForPrincipal(p1, 10)
      expect(groupMems.some(m => m.content.includes('[assistant] 第一条很长的群聊吐槽内容在这里'))).toBe(true)

      // 2. 12-min ambient cooldown MUST be active (+60s suppressed)
      currentMs += 60_000
      const m2 = makeGroupMsg('gm_2', 'avenlo 再问一下这个 ai 代码 bug 怎么修？')
      const r2 = await pipeline.processBatch([m2], resolveQqTurnPrincipal({ messages: [m2], verifiedOwnerQqId: ownerId }))
      expect(r2).toMatchObject({ action: 'suppressed' })

      // 3. Within the 10-min near-duplicate window (+2 min), an @bot mention repeating the reply is suppressed
      currentMs += 60_000
      const m3 = makeGroupMsg('gm_3', '重复一下刚才的结论', true)
      const r3 = await pipeline.processBatch([m3], resolveQqTurnPrincipal({ messages: [m3], verifiedOwnerQqId: ownerId }))
      expect(r3).toEqual({ action: 'suppressed', reason: 'near_duplicate_group_reply' })

      // 4. Remaining 7 ambient replies with partial failure -> 9th on same UTC day hits daily_ambient_cap_8_reached
      for (let i = 2; i <= 8; i += 1) {
        currentMs += 15 * 60_000
        groupSendCount = 0
        llmReplyText = `第${i}轮完全不同的技术讨论内容编号_${i}_${'xyz'.repeat(i)} ||| 失败第二段`
        const mi = makeGroupMsg(`gm_cap_${i}`, `avenlo 聊聊第${i}个 ai 编程 bug 问题怎么样？`)
        const ri = await pipeline.processBatch([mi], resolveQqTurnPrincipal({ messages: [mi], verifiedOwnerQqId: ownerId }))
        expect(ri).toMatchObject({ action: 'replied', textSent: 1 })
      }
      currentMs += 15 * 60_000
      const m9 = makeGroupMsg('gm_cap_9', 'avenlo 第九次来问 ai 代码 bug 啦！')
      const r9 = await pipeline.processBatch([m9], resolveQqTurnPrincipal({ messages: [m9], verifiedOwnerQqId: ownerId }))
      expect(r9).toEqual({ action: 'suppressed', reason: 'daily_ambient_cap_8_reached' })

      // 5. Voice record send + fallback text send BOTH throw after bubble #1 (with Bili link) succeeded -> still logs chat + surf link
      llmReplyText = '推荐你看 https://www.bilibili.com/video/BV1xx411c7mD [voice:语音也发不出去]'
      privateSendCount = 0
      privateSendBehavior = async (idx) => {
        if (idx === 1) return { message_id: 'p_bubble_1' }
        throw new Error('TRANSPORT_BROKEN_ON_VOICE_AND_FALLBACK')
      }
      const ownerMsg: InboundQqMessage = {
        messageId: 'om_1',
        surface: 'qq_dm',
        senderId: ownerId,
        senderNickname: 'Owner',
        text: '给我推个视频',
        segments: [{ type: 'text', data: { text: '给我推个视频' } }],
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: currentMs,
      }
      const rOwner = await pipeline.processBatch([ownerMsg], resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId }))
      expect(rOwner).toMatchObject({ action: 'replied', textSent: 1, voiceSent: 0, fallbackTextForVoice: 0 })
      expect(surf.listRecentEntries(10).some(e => e.videoId === 'BV1xx411c7mD' && e.sharedToOwner)).toBe(true)

      // 6. If the very first bubble fails -> skipped with send_failed
      llmReplyText = '根本发不出去的消息'
      privateSendBehavior = async () => { throw new Error('SOCKET_DOWN') }
      const ownerMsg2: InboundQqMessage = { ...ownerMsg, messageId: 'om_2' }
      const failPrincipal = resolveQqTurnPrincipal({ messages: [ownerMsg2], verifiedOwnerQqId: ownerId })
      const rFailAll = await pipeline.processBatch([ownerMsg2], failPrincipal)
      expect(rFailAll).toEqual({ action: 'skipped', reason: 'send_failed' })

      pipeline.dispose()
    } finally {
      raw.close()
    }
  })

  it('P1 #5: OneBotClient & withTurnSignal abort hung non-signal-aware getMessage, fetchPttText, getRecord, and fetchVideoLinkDigest promptly', async () => {
    const { raw, db } = createMemDb()
    try {
      // 5a. QqOneBotClient.getMessage / fetchPttText / getRecord reject immediately on AbortSignal
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
      const fakeSocket: WebSocketLike = {
        readyState: 1,
        send: () => {},
        close: () => {},
        on(event, listener) {
          const list = listeners.get(event) ?? []
          list.push(listener as (...args: unknown[]) => void)
          listeners.set(event, list)
        },
      }
      const realClient = new QqOneBotClient({
        wsUrl: 'ws://127.0.0.1:3001',
        selfQqId: '99999',
        createSocket: async () => fakeSocket,
      })
      await realClient.connect()

      const ac1 = new AbortController()
      const pMsg = realClient.getMessage('12345', ac1.signal)
      const pPtt = realClient.fetchPttText('12345', ac1.signal)
      const pRec = realClient.getRecord('voice.amr', 'wav', ac1.signal)
      ac1.abort(new Error('ABORTED_IMMEDIATELY'))
      await expect(pMsg).rejects.toThrow('ABORTED_IMMEDIATELY')
      await expect(pPtt).rejects.toThrow('ABORTED_IMMEDIATELY')
      await expect(pRec).rejects.toThrow('ABORTED_IMMEDIATELY')
      realClient.dispose()

      // 5b. TurnPipeline with non-signal-aware hung getMessage aborts promptly on cancelInFlight()
      const memory = new QqMemoryAdapter(db)
      const stickers = new QqStickerVault(db)
      const surf = new CompanionSurfLedger(db)
      const ownerId = asQqUserId('10001')
      memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

      let getMessageSignal: AbortSignal | undefined
      let pttSignal: AbortSignal | undefined
      const stubClient = createStubClient({
        getMessage: (_id, signal) => {
          getMessageSignal = signal
          return new Promise(() => {}) // Deliberately ignores signal and never resolves!
        },
        fetchPttText: (_id, signal) => {
          pttSignal = signal
          return new Promise(() => {}) // Deliberately ignores signal and never resolves!
        },
        getRecord: () => new Promise(() => {}),
      })
      const pipeline = createQqTurnPipeline({
        memory,
        stickers,
        surf,
        voiceQueue: {
          synthesizeReply: async () => ({
            ok: false, reason: 'empty-speakable', message: 'skip', textOnlyBlocks: [], stickerQueries: [],
          }),
        },
        getClient: () => stubClient,
        getLlm: () => ({
          async prepareCall() {
            return {
              config: {},
              async *streamEphemeral() {
                yield { type: 'text-delta', text: 'ok' }
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
              async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
            }
          },
        }),
        getAttachments: () => undefined,
        getVoiceAsr: () => undefined,
        getFocusState: () => 'L2_IDLE_TRANSITION',
        getModelSelection: () => ({ provider: 'p', model: 'm' }),
        isSilent: () => false,
        isDisposed: () => false,
        nowMs: () => 2_000,
      })

      const quoteMsg: InboundQqMessage = {
        messageId: 'hung-quote-1',
        surface: 'qq_dm',
        senderId: ownerId,
        senderNickname: 'Owner',
        text: '看引用',
        segments: [{ type: 'reply', data: { id: 'ref-999' } }, { type: 'text', data: { text: '看引用' } }],
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 2_000,
      }
      const t0 = Date.now()
      const pendingQuote = pipeline.processBatch([quoteMsg], resolveQqTurnPrincipal({ messages: [quoteMsg], verifiedOwnerQqId: ownerId }))
      await new Promise(r => setTimeout(r, 20))
      pipeline.cancelInFlight()
      const resQuote = await pendingQuote
      expect(resQuote).toEqual({ action: 'skipped', reason: 'silent_latch_active' })
      expect(Date.now() - t0).toBeLessThan(1_500)
      expect(getMessageSignal?.aborted).toBe(true)

      // 5c. Hung PTT preprocessing aborts promptly via withTimeout + AbortSignal
      const pttMsg: InboundQqMessage = {
        messageId: 'hung-ptt-1',
        surface: 'qq_dm',
        senderId: ownerId,
        senderNickname: 'Owner',
        text: '',
        segments: [{ type: 'record', data: { file: 'hung.amr' } }],
        isMentionBot: true,
        isReplyToBot: false,
        receivedAtMs: 2_100,
      }
      const t1 = Date.now()
      const pendingPtt = pipeline.processBatch([pttMsg], resolveQqTurnPrincipal({ messages: [pttMsg], verifiedOwnerQqId: ownerId }))
      await new Promise(r => setTimeout(r, 20))
      pipeline.cancelInFlight()
      const resPtt = await pendingPtt
      expect(resPtt).toEqual({ action: 'skipped', reason: 'silent_latch_active' })
      expect(Date.now() - t1).toBeLessThan(1_500)
      expect(pttSignal?.aborted).toBe(true)

      // 5d. fetchVideoLinkDigest propagates AbortSignal (Bilibili & Douyin offscreen cleanup)
      const acVideo = new AbortController()
      let fetchSawSignal: AbortSignal | undefined
      const biliAbortPromise = fetchVideoLinkDigest('https://www.bilibili.com/video/BV1xx411c7mD', {
        signal: acVideo.signal,
        resolveHostIps: async () => ['113.96.232.215'],
        fetchImpl: (_url, init) => {
          fetchSawSignal = init?.signal ?? undefined
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('video fetch aborted')
              err.name = 'AbortError'
              reject(err)
            }, { once: true })
          })
        },
      })
      await new Promise(r => setTimeout(r, 15))
      acVideo.abort(new Error('VIDEO_ABORTED'))
      await expect(biliAbortPromise).rejects.toThrow(/aborted|VIDEO_ABORTED/iu)
      expect(fetchSawSignal?.aborted).toBe(true)

      // Douyin offscreen driver disposes handle cleanly if aborted mid-readHtml
      const acDouyin = new AbortController()
      let offscreenDisposed = false
      const douyinPromise = fetchVideoLinkDigest('https://www.douyin.com/video/7123456789012345678', {
        signal: acDouyin.signal,
        resolveHostIps: async () => ['113.96.232.215'],
        fetchImpl: async () => new Response('<html>no data</html>', { status: 200 }),
        offscreenDriver: {
          async openIsolated() {
            return {
              readHtml: () => new Promise<string>(() => {}),
              dispose: async () => { offscreenDisposed = true },
            }
          },
        },
      })
      await new Promise(r => setTimeout(r, 20))
      acDouyin.abort(new Error('DOUYIN_ABORTED'))
      await expect(douyinPromise).rejects.toThrow('DOUYIN_ABORTED')
      expect(offscreenDisposed).toBe(true)

      pipeline.dispose()
    } finally {
      raw.close()
    }
  })

  it('P1 #6: readSessionLensFailClosed fails closed to incognito on unexpected lens values and unknown header.memoryLens', () => {
    const makeAgent = (id: string, memoryLens?: string): StructuralBridgeAgent => ({
      id,
      session: {
        id,
        header: {
          id,
          ...(memoryLens !== undefined ? { memoryLens } : {}),
        },
      },
      followup: () => {},
      cancel: () => {},
    })

    const lensBySession = new Map<string, unknown>([
      ['sess-full', 'full'],
      ['sess-workspace', 'workspace'],
      ['sess-incognito', 'incognito'],
      ['sess-unknown-str', 'private'],
      ['sess-null', null],
      ['sess-undef', undefined],
      ['sess-num', 42],
      ['sess-empty', ''],
      ['sess-header-bad', 'full'],
    ])

    const allAgents = [
      makeAgent('sess-full'),
      makeAgent('sess-workspace'),
      makeAgent('sess-incognito'),
      makeAgent('sess-unknown-str'),
      makeAgent('sess-null'),
      makeAgent('sess-undef'),
      makeAgent('sess-num'),
      makeAgent('sess-empty'),
      makeAgent('sess-header-bad', 'restricted'),
    ]
    const agentsRegistry = {
      roots: () => allAgents,
      get: (id: string) => allAgents.find(a => a.id === id),
    }
    const warnings: string[] = []
    const ctx: DshHostContextLike = {
      get(key: string) {
        if (key === 'agents') return agentsRegistry
        if (key === 'avenloMemoryContext') {
          return {
            getSessionLens(sessionId: string) {
              return lensBySession.get(sessionId)
            },
          }
        }
        return undefined
      },
    }

    const eligible = listEligibleDesktopRoots(ctx, { warn: (msg) => { warnings.push(msg) } })
    expect(eligible.map(e => e.sessionId).sort()).toEqual(['sess-full', 'sess-workspace'])
    expect(isEligibleDesktopRootAgent(ctx, agentsRegistry, makeAgent('sess-unknown-str'))).toBe(false)
    expect(isEligibleDesktopRootAgent(ctx, agentsRegistry, makeAgent('sess-null'))).toBe(false)
    expect(isEligibleDesktopRootAgent(ctx, agentsRegistry, makeAgent('sess-header-bad', 'restricted'))).toBe(false)
    expect(warnings.some(w => w.includes('unexpected session lens value'))).toBe(true)
  })

  it('P1 #7: isNapcatProcessMetadata strictly requires qq.exe/napcat* executable or exact managedDir boundary (never matches arbitrary \\qq\\ paths)', () => {
    const managedDir = 'C:\\Users\\demo\\.dsh\\avenlo\\qq\\napcat'

    // MUST reject unrelated processes even when their path contains \qq\, /qq/, or "napcat" in script args
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: 'node D:\\project\\Avenlo\\packages\\avenlo\\qq\\dev.js',
    }, managedDir)).toBe(false)
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: 'node D:\\project\\Avenlo\\packages\\avenlo\\qq\\dev.js',
    }, '')).toBe(false)
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: 'node D:\\project\\Avenlo\\packages\\avenlo\\qq\\tests\\napcat.spec.ts',
    }, managedDir)).toBe(false)
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      commandLine: 'notepad.exe D:\\docs\\qq\\qqnt-notes.txt',
    }, managedDir)).toBe(false)
    // Prefix collision on managedDir must also fail
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Users\\demo\\.dsh\\avenlo\\qq\\napcat-backup\\node.exe',
      commandLine: 'node "C:\\Users\\demo\\.dsh\\avenlo\\qq\\napcat-backup\\app.js"',
    }, managedDir)).toBe(false)
    // Empty executablePath with node passing a qq.exe argument must fail
    expect(isNapcatProcessMetadata({
      executablePath: '',
      commandLine: 'node D:\\some\\dir\\qq.exe',
    }, managedDir)).toBe(false)

    // MUST accept genuine QQ.exe, NapCat binaries, and managedDir node/cmd launchers
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
      commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe" --enable-logging',
    }, managedDir)).toBe(true)
    expect(isNapcatProcessMetadata({
      executablePath: `${managedDir}\\NapCatWinBootMain.exe`,
      commandLine: `"${managedDir}\\NapCatWinBootMain.exe"`,
    }, managedDir)).toBe(true)
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: `node "${managedDir}\\napcat\\napcat.mjs"`,
    }, managedDir)).toBe(true)
    expect(isNapcatProcessMetadata({
      executablePath: 'C:\\Windows\\System32\\cmd.exe',
      commandLine: `cmd.exe /d /s /c call "${managedDir}\\launcher.bat"`,
    }, managedDir)).toBe(true)
    expect(isNapcatProcessMetadata({
      executablePath: '',
      commandLine: '"C:\\Program Files\\Tencent\\QQNT\\QQ.exe" --foo',
    }, '')).toBe(true)
  })

  it('P2 #8: resolveDouyinViaOffscreenDriver handles late handle.dispose() rejection after abort with zero unhandledRejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.on('unhandledRejection', onUnhandled)
    try {
      type OffscreenHandle = Awaited<ReturnType<Parameters<typeof resolveDouyinViaOffscreenDriver>[1]['openIsolated']>>
      let resolveOpen!: (handle: OffscreenHandle) => void
      const ac = new AbortController()
      const pending = resolveDouyinViaOffscreenDriver(
        'https://www.douyin.com/video/7123456789012345678',
        {
          openIsolated: () => new Promise<OffscreenHandle>((resolve) => {
            resolveOpen = resolve
          }),
        },
        12_000,
        ac.signal,
      )

      ac.abort(new Error('ABORT_DURING_OPEN'))
      await expect(pending).rejects.toThrow('ABORT_DURING_OPEN')

      let disposeInvoked = false
      resolveOpen({
        readHtml: async () => '',
        dispose: async () => {
          disposeInvoked = true
          throw new Error('late dispose boom')
        },
      })
      await new Promise(r => setTimeout(r, 25))

      expect(disposeInvoked).toBe(true)
      expect(unhandled).toEqual([])
      expect(warnSpy).toHaveBeenCalledWith(
        '[avenlo-qq] late Douyin offscreen handle dispose failed:',
        expect.objectContaining({ message: 'late dispose boom' }),
      )

      // Also verify late openIsolated rejection after abort emits zero unhandledRejection
      let rejectOpen!: (err: Error) => void
      const ac2 = new AbortController()
      const pending2 = resolveDouyinViaOffscreenDriver(
        'https://www.douyin.com/video/7123456789012345678',
        {
          openIsolated: () => new Promise<OffscreenHandle>((_resolve, reject) => {
            rejectOpen = reject
          }),
        },
        12_000,
        ac2.signal,
      )
      ac2.abort(new Error('ABORT_BEFORE_REJECT'))
      await expect(pending2).rejects.toThrow('ABORT_BEFORE_REJECT')
      rejectOpen(new Error('late open boom'))
      await new Promise(r => setTimeout(r, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
