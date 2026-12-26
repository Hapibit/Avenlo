import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  attachQqDesktopTools,
  buildOutboundMessageSegments,
  CompanionSurfLedger,
  computeBubbleGapMs,
  computeTypingDelayMs,
  createAvenloQqRuntime,
  createQqDesktopToolDefinitions,
  createQqTurnPipeline,
  filterToolsForQqPrincipal,
  normalizeOneBotEvent,
  normalizeOneBotPokeEvent,
  parseCqMessage,
  QQ_FACE_NAME_TO_ID,
  QqCompanionUiService,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  runIdleSurfTick,
  splitIntoBubbles,
  type DshHostContextLike,
  type InboundQqMessage,
  type QqBehaviorConfig,
  type SqlDatabaseLike,
  type WebSocketLike,
} from '../src/runtime.ts'

interface ActionMockHandler {
  (action: string, params: Record<string, unknown>): unknown
}

function createActionSocketHarness(onAction?: ActionMockHandler): {
  socket: WebSocketLike
  sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }>
  emitFrame: (frame: Record<string, unknown>) => void
} {
  const sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }> = []
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket: WebSocketLike = {
    readyState: 1,
    send(data: string) {
      const parsed = JSON.parse(data) as { action: string; params: Record<string, unknown>; echo?: string }
      sent.push(parsed)
      if (typeof parsed.echo === 'string') {
        const replyData = onAction ? onAction(parsed.action, parsed.params) : { message_id: 100 + sent.length }
        for (const fn of handlers.get('message') ?? []) {
          fn(JSON.stringify({ status: 'ok', retcode: 0, data: replyData, echo: parsed.echo }))
        }
      }
    },
    close() {
      // test double close
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      handlers.set(event, list)
    },
  }
  return {
    socket,
    sent,
    emitFrame(frame) {
      for (const fn of handlers.get('message') ?? []) fn(JSON.stringify(frame))
    },
  }
}

describe('OneBot v11 codec, faces, CQ fallback, poke events, and client actions', () => {
  it('parses [CQ:...] strings, converts inbound/outbound QQ faces, and validates outbound [at:QQ]', () => {
    const rawCq = '[CQ:reply,id=9001,qq=123456][CQ:at,qq=123456] 你好&#44;看看 [CQ:face,id=319][CQ:face,id=277][CQ:image,file=pic.png,url=https://gchat.qpic.cn/a.png]'
    const parsedSegs = parseCqMessage(rawCq)
    expect(parsedSegs.map(s => s.type)).toEqual(['reply', 'at', 'text', 'face', 'face', 'image'])

    const normalized = normalizeOneBotEvent({
      post_type: 'message',
      message_type: 'group',
      message_id: 'm-cq-1',
      user_id: '20002',
      group_id: '90001',
      sender: { card: '小明' },
      message: rawCq,
    }, '123456', 1_000)
    expect(normalized).not.toBeNull()
    expect(normalized?.isMentionBot).toBe(true)
    expect(normalized?.isReplyToBot).toBe(true)
    expect(normalized?.text).toContain('你好,看看 [旺柴][狗头]')

    for (const [token, faceId] of Object.entries(QQ_FACE_NAME_TO_ID)) {
      const outSegs = buildOutboundMessageSegments(`收到 ${token}`)
      expect(outSegs).toEqual([
        { type: 'text', data: { text: '收到 ' } },
        { type: 'face', data: { id: faceId } },
      ])
    }

    const groupOut = buildOutboundMessageSegments('[at:20002] [at:999999] [at:all] 哈喽 [捂脸]', {
      allowedAtQqIds: new Set(['20002']),
    })
    expect(groupOut).toEqual([
      { type: 'at', data: { qq: '20002' } },
      { type: 'text', data: { text: '  [at:all] 哈喽 ' } },
      { type: 'face', data: { id: '264' } },
    ])
  })

  it('normalizes inbound poke notices and supports getFriendList, getGroupList, getMessage, setInputStatus, and pokes', async () => {
    const poke = normalizeOneBotPokeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 90001,
      user_id: 20002,
      target_id: 123456,
    }, '123456', 5_000)
    expect(poke).toEqual({
      surface: 'qq_group',
      senderId: asQqUserId('20002'),
      targetId: asQqUserId('123456'),
      groupId: asQqGroupId('90001'),
      receivedAtMs: 5_000,
    })
    expect(normalizeOneBotPokeEvent({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      user_id: 123456,
      target_id: 20002,
    }, '123456')).toBeNull()

    const receivedPokes: unknown[] = []
    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') {
        return [{ user_id: 10001, nickname: '主人昵称', remark: '老大' }, { user_id: 20002, nickname: '小红', remark: '' }]
      }
      if (action === 'get_group_list') {
        return [{ group_id: 90001, group_name: '深夜摸鱼群', member_count: 18 }]
      }
      if (action === 'get_msg') {
        return { message_id: 777, user_id: 10001, sender: { nickname: '老大' }, message: '[CQ:face,id=319] 今天吃啥' }
      }
      return { message_id: 555 }
    })

    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
      onPoke: evt => receivedPokes.push(evt),
    })
    await client.connect()

    const friends = await client.getFriendList()
    expect(friends).toHaveLength(2)
    expect(friends[0]?.displayName).toBe('老大')

    const groups = await client.getGroupList()
    expect(groups).toEqual([{ groupId: '90001', groupName: '深夜摸鱼群', memberCount: 18 }])

    const quoted = await client.getMessage('777')
    expect(quoted).toMatchObject({ messageId: '777', senderName: '老大', text: '[旺柴] 今天吃啥' })

    await client.setInputStatus('10001', 1)
    await client.sendGroupPoke('90001', '20002')
    await client.sendFriendPoke('10001')
    await client.sendSegments({ targetType: 'private', targetId: '10001' }, [{ type: 'text', data: { text: 'hi' } }])
    expect(harness.sent.map(f => f.action)).toEqual([
      'get_friend_list',
      'get_group_list',
      'get_msg',
      'set_input_status',
      'group_poke',
      'friend_poke',
      'send_private_msg',
    ])

    harness.emitFrame({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      user_id: 10001,
      target_id: 123456,
    })
    expect(receivedPokes).toHaveLength(1)

    client.setSilentLatch(true)
    await expect(client.setInputStatus('10001', 1)).rejects.toThrow('PANIC_SILENT_ACTIVE')
    await expect(client.sendFriendPoke('10001')).rejects.toThrow('PANIC_SILENT_ACTIVE')
    await expect(client.sendGroupPoke('90001', '20002')).rejects.toThrow('PANIC_SILENT_ACTIVE')
    client.dispose()
  })
})

describe('Trust enforcement, behavior config, companion persona privacy wall, and humanized pacing', () => {
  it('enforces blocked contacts, stranger private gating, autoReplyEnabled, and groupReplyMode', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const stickers = new QqStickerVault(db)
    const surf = new CompanionSurfLedger(db)
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    const blockedId = asQqUserId('30003')
    const groupId = asQqGroupId('90001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    memory.setScopeTrustStatus(`social_dm:qq:${blockedId}`, 'blocked', 1_100)

    const harness = createActionSocketHarness()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
    })
    await client.connect()

    let behavior: QqBehaviorConfig = {
      autoReplyEnabled: true,
      groupReplyMode: 'mention',
      allowStrangerPrivate: false,
      pokeBackEnabled: true,
      biliShareToOwnerEnabled: true,
      bubbleHumanizeEnabled: false,
    }
    let llmCalls = 0
    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      voiceQueue: {
        synthesizeReply: async () => ({
          ok: false, reason: 'empty-speakable', message: 'skip', textOnlyBlocks: [], stickerQueries: [],
        }),
      },
      getClient: () => client,
      getLlm: () => ({
        async generate() {
          llmCalls += 1
          return { text: `回复#${llmCalls}` }
        },
      }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      getBehaviorConfig: () => behavior,
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 5_000,
    })

    const mkMsg = (
      id: string,
      senderId: ReturnType<typeof asQqUserId>,
      surface: 'qq_dm' | 'qq_group',
      text: string,
      opts?: { groupId?: ReturnType<typeof asQqGroupId>; mention?: boolean },
    ): InboundQqMessage => ({
      messageId: id,
      senderId,
      senderNickname: `U${senderId}`,
      surface,
      ...(opts?.groupId ? { groupId: opts.groupId } : {}),
      text,
      isMentionBot: opts?.mention ?? false,
      isReplyToBot: false,
      receivedAtMs: 5_000,
      segments: [{ type: 'text', data: { text } }],
    })

    // 1. Blocked contact silently ignored
    const blockedMsg = mkMsg('b1', blockedId, 'qq_dm', '你好')
    const blockedPrincipal = resolveQqTurnPrincipal({ messages: [blockedMsg], verifiedOwnerQqId: ownerId })
    expect(await pipeline.processBatch([blockedMsg], blockedPrincipal)).toEqual({
      action: 'suppressed',
      reason: 'contact_blocked',
    })

    // 2. Stranger DM blocked when allowStrangerPrivate === false
    const strangerMsg = mkMsg('s1', friendId, 'qq_dm', '陌生人来敲门')
    const strangerPrincipal = resolveQqTurnPrincipal({ messages: [strangerMsg], verifiedOwnerQqId: ownerId })
    expect(await pipeline.processBatch([strangerMsg], strangerPrincipal)).toEqual({
      action: 'suppressed',
      reason: 'stranger_private_blocked',
    })

    // 3. Allowlisting the friend permits DM auto-reply
    memory.setScopeTrustStatus(`social_dm:qq:${friendId}`, 'allowlisted', 5_100)
    const allowedMsg = mkMsg('s2', friendId, 'qq_dm', '现在在白名单啦')
    expect((await pipeline.processBatch([allowedMsg], strangerPrincipal)).action).toBe('replied')

    // 4. Owner DM always allowed even when allowStrangerPrivate === false
    const ownerMsg = mkMsg('o1', ownerId, 'qq_dm', '主人测试')
    const ownerPrincipal = resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId })
    expect((await pipeline.processBatch([ownerMsg], ownerPrincipal)).action).toBe('replied')

    // 5. autoReplyEnabled === false pauses replies
    behavior = { ...behavior, autoReplyEnabled: false }
    const pausedMsg = mkMsg('o2', ownerId, 'qq_dm', '先暂停')
    expect(await pipeline.processBatch([pausedMsg], ownerPrincipal)).toEqual({
      action: 'suppressed',
      reason: 'auto_reply_disabled',
    })

    // 6. groupReplyMode: 'mention' suppresses ambient group chatter, 'all' replies without @bot
    behavior = { ...behavior, autoReplyEnabled: true, groupReplyMode: 'mention' }
    const gAmbient = mkMsg('g1', friendId, 'qq_group', '今天午饭吃什么呀？', { groupId, mention: false })
    const gPrincipal = resolveQqTurnPrincipal({ messages: [gAmbient], verifiedOwnerQqId: ownerId })
    expect(await pipeline.processBatch([gAmbient], gPrincipal)).toEqual({
      action: 'suppressed',
      reason: 'group_mode_mention_only',
    })

    behavior = { ...behavior, groupReplyMode: 'all' }
    const gAll = mkMsg('g2', friendId, 'qq_group', '今天午饭吃什么呀？', { groupId, mention: false })
    expect((await pipeline.processBatch([gAll], gPrincipal)).action).toBe('replied')

    expect(llmCalls).toBe(3)
    pipeline.dispose()
    client.dispose()
  })

  it('injects live companion persona/mood/dayplan while enforcing owner_main vs social privacy wall', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    const harness = createActionSocketHarness()
    const capturedCalls: Array<{ readonly system: string; readonly user: string }> = []
    let nowClock = 10_000

    const ctx: DshHostContextLike = {
      avenloCoreDb: db,
      llm: {
        async generate(req) {
          const firstText = (req.content[0] as { text?: string } | undefined)?.text ?? ''
          capturedCalls.push({ system: req.systemPrompt ?? '', user: firstText })
          return { text: '好的呀' }
        },
      },
      get(name: string) {
        if (name === 'avenloCompanion') {
          return {
            snapshot: () => ({
              persona: {
                name: '小岚',
                description: '热爱天文与咖啡的毒舌桌面搭子',
                style: {
                  length: 'short',
                  playfulness: 75,
                  filler: true,
                  custom: '说话轻快自然',
                  userAddresses: [{ name: '阿明老板' }],
                },
              },
              growthEnabled: true,
              growth: [{ text: '记住主人怕辣', enabled: true }],
              mood: { label: '轻快好奇' },
              vitals: { label: '精神饱满' },
            }),
            moodLabel: () => '轻快好奇',
            ambientNow: () => ({
              activity: '在书桌旁翻看星图',
              location: '书房',
              duePromises: [{ text: '周五提醒主人交房租' }],
            }),
          }
        }
        return undefined
      },
    }

    const rt = createAvenloQqRuntime(ctx, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => nowClock,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    // Owner DM gets full persona + growth + promises + custom owner address
    harness.emitFrame({
      post_type: 'message',
      message_type: 'private',
      message_id: 'p-owner-1',
      user_id: Number(ownerId),
      sender: { nickname: 'Owner' },
      message: [{ type: 'text', data: { text: '在干嘛呢' } }],
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    nowClock += 10_000
    // Social DM gets companion's persona/mood/dayplan, NEVER owner growth/promises/addresses
    harness.emitFrame({
      post_type: 'message',
      message_type: 'private',
      message_id: 'p-friend-1',
      user_id: Number(friendId),
      sender: { nickname: '小红' },
      message: [{ type: 'text', data: { text: '你好呀' } }],
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(capturedCalls).toHaveLength(2)
    expect(capturedCalls[0]?.system).toContain('小岚')
    expect(capturedCalls[0]?.system).toContain('阿明老板')
    expect(capturedCalls[0]?.system).not.toContain('记住主人怕辣')
    expect(capturedCalls[0]?.system).not.toContain('轻快好奇')
    expect(capturedCalls[0]?.system).not.toContain('在书桌旁翻看星图')
    expect(capturedCalls[0]?.system).not.toContain('周五提醒主人交房租')
    expect(capturedCalls[0]?.user).toContain('<turn_directives trust="system">')
    expect(capturedCalls[0]?.user).toContain('current_address_hint: 阿明老板')
    expect(capturedCalls[0]?.user).toContain('<turn_context trust="data_only">')
    expect(capturedCalls[0]?.user).toContain('<companion_backdrop simulated="true" owner="companion-self">')
    expect(capturedCalls[0]?.user).toContain('轻快好奇')
    expect(capturedCalls[0]?.user).toContain('在书桌旁翻看星图')
    expect(capturedCalls[0]?.user).toContain('记住主人怕辣')
    expect(capturedCalls[0]?.user).toContain('周五提醒主人交房租')

    expect(capturedCalls[1]?.system).toContain('小岚')
    expect(capturedCalls[1]?.system).not.toContain('轻快好奇')
    expect(capturedCalls[1]?.system).not.toContain('在书桌旁翻看星图')
    expect(capturedCalls[1]?.system).not.toContain('阿明老板')
    expect(capturedCalls[1]?.system).not.toContain('记住主人怕辣')
    expect(capturedCalls[1]?.system).not.toContain('周五提醒主人交房租')
    expect(capturedCalls[1]?.user).toContain('<turn_context trust="data_only">')
    expect(capturedCalls[1]?.user).toContain('轻快好奇')
    expect(capturedCalls[1]?.user).toContain('在书桌旁翻看星图')
    expect(capturedCalls[1]?.user).not.toContain('阿明老板')
    expect(capturedCalls[1]?.user).not.toContain('记住主人怕辣')
    expect(capturedCalls[1]?.user).not.toContain('周五提醒主人交房租')

    await rt.dispose()
  })

  it('humanizes bubbles (URL-safe split, typing/gap delays, set_input_status), fetches quotes via get_msg, rate-limits, and blocks near-duplicate group replies', async () => {
    // 1. URL-safe splitIntoBubbles never slices URLs
    const longUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?p=1&spm_id_from=333.999'
    const bubbles = splitIntoBubbles(
      `先给你发个超有用的参考链接 ${longUrl} 记得收藏！然后顺便把第二段的详细说明也写完，这样就能自然拆成两条气泡啦！`,
      { maxCharsPerBubble: 75 },
    )
    expect(bubbles.length).toBeGreaterThanOrEqual(2)
    expect(bubbles.some(b => b.includes(longUrl))).toBe(true)
    expect(computeTypingDelayMs('你好')).toBeGreaterThanOrEqual(450)
    expect(computeTypingDelayMs('x'.repeat(200))).toBeLessThanOrEqual(1_100)
    expect(computeBubbleGapMs('好的')).toBeGreaterThanOrEqual(450)
    expect(computeBubbleGapMs('x'.repeat(200))).toBeLessThanOrEqual(950)

    // 2. Per-scope rate limiter enforces minGap, per-minute, and per-hour caps
    let rlClock = 100_000
    const limiter = new QqOutboundRateLimiter({ minGapMs: 2_000, maxPerMinute: 3, maxPerHour: 4, nowMs: () => rlClock })
    expect(limiter.tryConsume('s1').allowed).toBe(true)
    expect(limiter.tryConsume('s1')).toMatchObject({ allowed: false, reason: 'min_gap' })
    rlClock += 2_000
    expect(limiter.tryConsume('s1').allowed).toBe(true)
    rlClock += 2_000
    expect(limiter.tryConsume('s1').allowed).toBe(true)
    rlClock += 2_000
    expect(limiter.tryConsume('s1')).toMatchObject({ allowed: false, reason: 'minute_cap' })
    rlClock += 65_000
    expect(limiter.tryConsume('s1').allowed).toBe(true)
    rlClock += 65_000
    expect(limiter.tryConsume('s1')).toMatchObject({ allowed: false, reason: 'hour_cap' })

    // 3. Pipeline: typing delay + bubble gap + set_input_status + get_msg quote + isNearDuplicateGroupReply
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const stickers = new QqStickerVault(db)
    const surf = new CompanionSurfLedger(db)
    const ownerId = asQqUserId('10001')
    const peerId = asQqUserId('20002')
    const groupId = asQqGroupId('90001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

    const harness = createActionSocketHarness((action) => {
      if (action === 'get_msg') {
        return { message_id: 888, user_id: 10001, sender: { nickname: 'Owner' }, message: '明天八点开会' }
      }
      return { message_id: 200 }
    })
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const sleepCalls: number[] = []
    let turnClock = 200_000
    const pipeLimiter = new QqOutboundRateLimiter({ minGapMs: 2_000, maxPerMinute: 10, maxPerHour: 100, nowMs: () => turnClock })
    const promptsSeen: string[] = []
    let nextReply = '第一条消息 [旺柴]|||第二条消息'

    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      voiceQueue: {
        synthesizeReply: async () => ({
          ok: false, reason: 'empty-speakable', message: 'skip', textOnlyBlocks: [], stickerQueries: [],
        }),
      },
      rateLimiter: pipeLimiter,
      getClient: () => client,
      getLlm: () => ({
        async generate(req) {
          promptsSeen.push((req.content[0] as { text?: string })?.text ?? '')
          return { text: nextReply }
        },
      }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      getBehaviorConfig: () => ({
        autoReplyEnabled: true,
        groupReplyMode: 'all',
        allowStrangerPrivate: true,
        pokeBackEnabled: true,
        biliShareToOwnerEnabled: true,
        bubbleHumanizeEnabled: true,
      }),
      isSilent: () => false,
      isDisposed: () => false,
      sleep: async (ms) => { sleepCalls.push(ms) },
      nowMs: () => turnClock,
    })

    // Private reply with quoted message -> fetches get_msg, sends set_input_status, sleeps twice, sends face segment
    const quotedDm: InboundQqMessage = {
      messageId: 'q1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '这个别忘了',
      isMentionBot: false,
      isReplyToBot: true,
      receivedAtMs: turnClock,
      segments: [{ type: 'reply', data: { id: '888' } }, { type: 'text', data: { text: '这个别忘了' } }],
    }
    const ownerPrincipal = resolveQqTurnPrincipal({ messages: [quotedDm], verifiedOwnerQqId: ownerId })
    const dmRes = await pipeline.processBatch([quotedDm], ownerPrincipal)
    expect(dmRes).toMatchObject({ action: 'replied', textSent: 2 })
    expect(promptsSeen[0]).toContain('Owner: 明天八点开会')
    expect(harness.sent.some(f => f.action === 'set_input_status')).toBe(true)
    expect(sleepCalls).toHaveLength(2)
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(450)
    expect(sleepCalls[0]).toBeLessThanOrEqual(1_100)
    expect(sleepCalls[1]).toBeGreaterThanOrEqual(450)
    expect(sleepCalls[1]).toBeLessThanOrEqual(950)

    // Group near-duplicate suppression via isNearDuplicateGroupReply
    nextReply = '[at:20002] 今天天气真不错呀，一起去散散步吧 [旺柴]'
    const g1: InboundQqMessage = {
      messageId: 'grp-1',
      senderId: peerId,
      senderNickname: 'Alice',
      surface: 'qq_group',
      groupId,
      text: '天气真好',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: turnClock,
      segments: [{ type: 'text', data: { text: '天气真好' } }],
    }
    const grpPrincipal = resolveQqTurnPrincipal({ messages: [g1], verifiedOwnerQqId: ownerId })
    expect((await pipeline.processBatch([g1], grpPrincipal)).action).toBe('replied')

    // Verify outbound group message included validated [at:20002] and face 319
    const grpSend = harness.sent.find(f => f.action === 'send_group_msg')
    expect(grpSend?.params.message).toEqual([
      { type: 'at', data: { qq: '20002' } },
      { type: 'text', data: { text: ' 今天天气真不错呀，一起去散散步吧 ' } },
      { type: 'face', data: { id: '319' } },
    ])

    // Second near-identical reply in same group is suppressed
    turnClock += 5_000
    nextReply = '[at:20002] 今天天气真不错呀，一起去散散步吧！ [旺柴]'
    const g2: InboundQqMessage = { ...g1, messageId: 'grp-2', receivedAtMs: turnClock }
    expect(await pipeline.processBatch([g2], grpPrincipal)).toEqual({
      action: 'suppressed',
      reason: 'near_duplicate_group_reply',
    })

    pipeline.dispose()
    client.dispose()
  })
})

describe('Chat RPCs, contact sync, desktop agent tools, poke-back, and Bilibili owner share', () => {
  it('supports syncContacts, listConversations, listMessages, sendManualMessage, setContactTrust, pushTestNudge, and owner @Remote guards', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    const groupId = asQqGroupId('90001')
    let clockMs = 500_000

    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') {
        return [
          { user_id: 10001, nickname: 'OwnerNick', remark: '主人本人' },
          { user_id: 20002, nickname: '小蓝', remark: '好朋友小蓝' },
        ]
      }
      if (action === 'get_group_list') {
        return [{ group_id: 90001, group_name: '开发交流群', member_count: 12 }]
      }
      return { message_id: 909 }
    })

    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => clockMs,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })

    // Save & persist all 6 new behavior config fields
    const saved = await rt.remote.saveSettings({
      expectedRevision: 1,
      autoReplyEnabled: false,
      groupReplyMode: 'all',
      allowStrangerPrivate: false,
      pokeBackEnabled: false,
      biliShareToOwnerEnabled: false,
      bubbleHumanizeEnabled: false,
    })
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      expect(saved.value).toMatchObject({
        autoReplyEnabled: false,
        groupReplyMode: 'all',
        allowStrangerPrivate: false,
        pokeBackEnabled: false,
        biliShareToOwnerEnabled: false,
        bubbleHumanizeEnabled: false,
      })
    }

    // Disconnected pushTestNudge reports honest gateway_disconnected
    const offlinePush = await rt.remote.pushTestNudge({ text: '连通测试' })
    expect(offlinePush).toEqual({
      ok: true,
      value: { delivered: false, reason: 'gateway_disconnected', targetQq: '10****01', sentAt: clockMs },
    })

    await rt.connectGateway()

    // Sync contacts merges owner onto owner_main + stores friend & group
    const syncRes = await rt.remote.syncContacts()
    expect(syncRes.ok).toBe(true)
    if (syncRes.ok) {
      expect(syncRes.value.friendsCount).toBe(2)
      expect(syncRes.value.groupsCount).toBe(1)
      const scopes = syncRes.value.conversations.map(c => c.scopeKey)
      expect(scopes).toContain('owner_main')
      expect(scopes).toContain(`social_dm:qq:${friendId}`)
      expect(scopes).toContain(`social_group:qq:${groupId}`)
      expect(scopes).not.toContain(`social_dm:qq:${ownerId}`)
    }

    // Manual send + message history + restart persistence
    clockMs += 1_000
    const sentRes = await rt.remote.sendManualMessage({
      targetType: 'private',
      targetId: friendId,
      text: '周末一起打游戏吗 [旺柴]',
    })
    expect(sentRes).toEqual({
      ok: true,
      value: { sent: true, scopeKey: `social_dm:qq:${friendId}`, messageId: '909', sentAt: clockMs },
    })

    // Test nudge succeeds when connected
    clockMs += 1_000
    const okPush = await rt.remote.pushTestNudge({ text: '滴滴滴测试成功' })
    expect(okPush).toEqual({
      ok: true,
      value: { delivered: true, reason: 'delivered', targetQq: '10****01', sentAt: clockMs },
    })

    // Set contact trust to blocked -> subsequent manual send rejected; owner_main blocked rejected
    const blockOwner = await rt.remote.setContactTrust({ scopeKey: 'owner_main', trustStatus: 'blocked' })
    expect(blockOwner.ok).toBe(false)
    const blockFriend = await rt.remote.setContactTrust({
      scopeKey: `social_dm:qq:${friendId}`,
      trustStatus: 'blocked',
    })
    expect(blockFriend).toEqual({ ok: true, value: { scopeKey: `social_dm:qq:${friendId}`, trustStatus: 'blocked' } })
    const blockedSend = await rt.remote.sendManualMessage({
      targetType: 'private',
      targetId: friendId,
      text: '应该被拦住',
    })
    expect(blockedSend.ok).toBe(false)

    // Verify @Remote owner principal guard rejects non-owner on all 6 new methods
    const cordis = new Context()
    const svc = new QqCompanionUiService(cordis, rt.remote)
    await expect(svc.listConversations()).rejects.toThrow('owner principal')
    await expect(svc.listMessages({ scopeKey: 'owner_main' })).rejects.toThrow('owner principal')
    await expect(svc.syncContacts()).rejects.toThrow('owner principal')
    await expect(svc.sendManualMessage({ targetType: 'private', targetId: friendId, text: 'hi' })).rejects.toThrow('owner principal')
    await expect(svc.setContactTrust({ scopeKey: `social_dm:qq:${friendId}`, trustStatus: 'known' })).rejects.toThrow('owner principal')
    await expect(svc.pushTestNudge()).rejects.toThrow('owner principal')

    await rt.dispose()

    // Restart over the same SQLite DB: conversations, messages, trust, and 6 behavior settings persist!
    const rt2 = createAvenloQqRuntime({ avenloCoreDb: db }, {}, { nowMs: () => clockMs + 5_000 })
    const ov2 = await rt2.remote.getOverview()
    expect(ov2.ok).toBe(true)
    if (ov2.ok) {
      expect(ov2.value).toMatchObject({
        autoReplyEnabled: false,
        groupReplyMode: 'all',
        allowStrangerPrivate: false,
        pokeBackEnabled: false,
        biliShareToOwnerEnabled: false,
        bubbleHumanizeEnabled: false,
      })
    }
    const msgs = await rt2.remote.listMessages({ scopeKey: `social_dm:qq:${friendId}`, limit: 10 })
    expect(msgs.ok).toBe(true)
    if (msgs.ok) {
      expect(msgs.value).toHaveLength(1)
      expect(msgs.value[0]?.text).toBe('周末一起打游戏吗 [旺柴]')
    }
    const convs2 = await rt2.remote.listConversations()
    expect(convs2.ok).toBe(true)
    if (convs2.ok) {
      const friendConv = convs2.value.find(c => c.scopeKey === `social_dm:qq:${friendId}`)
      expect(friendConv?.trustStatus).toBe('blocked')
      expect(friendConv?.displayName).toBe('好朋友小蓝')
    }
    await rt2.dispose()
  })

  it('registers owner-only desktop tools (avenlo_qq_list_contacts & avenlo_qq_send), enforces subagent/blocked/silent/rate guards, and strips from social turns', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    let clockMs = 800_000
    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') return [{ user_id: 20002, nickname: '小绿', remark: '' }]
      if (action === 'get_group_list') return []
      return { message_id: 321 }
    })
    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => clockMs,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    // Non-owner QQ turn strips both desktop QQ tools
    const socialPrincipal = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'soc-1', senderId: friendId, senderNickname: '小绿', surface: 'qq_dm',
        text: 'hi', isMentionBot: false, isReplyToBot: false, receivedAtMs: clockMs, segments: [],
      }],
      verifiedOwnerQqId: ownerId,
    })
    expect(filterToolsForQqPrincipal(['avenlo_qq_list_contacts', 'avenlo_qq_send', 'sticker_send'], socialPrincipal))
      .toEqual(['sticker_send'])

    // Attach desktop tools via mock agents/tools host context: installs on root agent, skips subagent
    const registered: string[] = []
    const rootAgent = {
      id: 'root-1',
      session: { id: 's-root', header: { origin: 'user', agentPreset: 'chat' } },
      ctx: {
        get(key: string) {
          if (key === 'tools') {
            return {
              register(def: { name: string }) {
                registered.push(def.name)
                return () => {}
              },
            }
          }
          return undefined
        },
      },
    }
    const subAgent = {
      id: 'sub-1',
      session: { id: 's-sub', header: { origin: 'subagent' } },
      ctx: rootAgent.ctx,
    }
    const disposeTools = attachQqDesktopTools({
      inject(_deps, cb) {
        cb({
          get(key: string) {
            if (key === 'agents') {
              return {
                list: () => [rootAgent, subAgent],
                roots: () => [rootAgent],
                get: (id: string) => (id === 'root-1' ? rootAgent : subAgent),
              }
            }
            return undefined
          },
        })
      },
    }, {
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })
    expect(registered).toEqual(['avenlo_qq_list_contacts', 'avenlo_qq_send'])
    disposeTools()

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })

    // Subagent execution is rejected
    await expect(listTool.execute({}, { agent: subAgent })).rejects.toThrow('subagents')
    await expect(sendTool.execute({ target_type: 'private', target_id: friendId, text: 'no' }, { agent: subAgent })).rejects.toThrow('subagents')

    // List contacts with live sync
    const listedRaw = await listTool.execute({ sync: true, query: '小绿' }, { agent: rootAgent })
    const listed = JSON.parse(listedRaw.result) as { ok: boolean; conversations: Array<{ targetId: string }> }
    expect(listed.ok).toBe(true)
    expect(listed.conversations.some(c => c.targetId === friendId)).toBe(true)

    // Un-allowlisted known friend without userQuestions is blocked with CONFIRMATION_REQUIRED
    const sendUnconfirmed = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: friendId, text: '未经确认不能直接发' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string; message?: string }
    expect(sendUnconfirmed.ok).toBe(false)
    expect(sendUnconfirmed.code).toBe('CONFIRMATION_REQUIRED')

    // Allowlist the friend, then desktop tool send succeeds, records in qq_chat_messages, and rate-limits immediate repeat
    const allowRes = await rt.remote.setContactTrust({ scopeKey: `social_dm:qq:${friendId}`, trustStatus: 'allowlisted' })
    expect(allowRes.ok).toBe(true)

    const send1 = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: friendId, text: '桌面端发来问候 [赞]' },
      { agent: rootAgent },
    )).result) as { ok: boolean; value?: { sent: boolean } }
    expect(send1.ok).toBe(true)
    expect(send1.value?.sent).toBe(true)

    const sendBurst = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: friendId, text: '连发第二条' },
      { agent: rootAgent },
    )).result) as { ok: boolean; message?: string }
    expect(sendBurst.ok).toBe(false)
    expect(sendBurst.message).toContain('rate limit')

    // Panic Silent blocks desktop tool sends immediately
    clockMs += 10_000
    await rt.remote.triggerPanicSilent()
    const sendSilent = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: friendId, text: '静音期间' },
      { agent: rootAgent },
    )).result) as { ok: boolean; message?: string }
    expect(sendSilent.ok).toBe(false)
    expect(sendSilent.message).toContain('Panic silent')

    await rt.dispose()
  })

  it('handles inbound QQ poke-back with trust/cooldown guards and shares Bilibili surf finds to Owner QQ setting shared_to_owner=1', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const peerId = asQqUserId('20002')
    const groupId = asQqGroupId('90001')
    let clockMs = 1_000_000
    const harness = createActionSocketHarness()

    const biliPopularFetch: typeof fetch = async () => new Response(JSON.stringify({
      code: 0,
      data: {
        list: [{
          bvid: 'BV1Ab411c7XY',
          title: '超解压的猫咪手工教程',
          desc: '手把手教你做毛毡小猫',
          owner: { name: '手工喵' },
        }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })

    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
      surfEnabled: true,
    }, {
      nowMs: () => clockMs,
      sleep: async () => {},
      createSocket: async () => harness.socket,
      surfFetchImpl: biliPopularFetch,
      surfResolveHostIps: async () => ['93.184.216.34'],
    })
    await rt.connectGateway()

    // 1. Group poke targeting bot -> pokes back + sends playful face reply + enforces cooldown
    const pokeRes1 = await rt.handlePoke({
      surface: 'qq_group',
      senderId: peerId,
      targetId: asQqUserId('123456'),
      groupId,
      receivedAtMs: clockMs,
    })
    expect(pokeRes1.handled).toBe(true)
    expect(pokeRes1.pokedBack).toBe(true)
    expect(harness.sent.some(f => f.action === 'group_poke')).toBe(true)
    expect(harness.sent.some(f => f.action === 'send_group_msg')).toBe(true)

    const pokeCooldown = await rt.handlePoke({
      surface: 'qq_group',
      senderId: peerId,
      targetId: asQqUserId('123456'),
      groupId,
      receivedAtMs: clockMs + 1_000,
    })
    expect(pokeCooldown).toMatchObject({ handled: false, reason: 'poke_cooldown' })

    // Blocked user poke is ignored
    await rt.remote.setContactTrust({ scopeKey: `social_dm:qq:${peerId}`, trustStatus: 'blocked' })
    clockMs += 30_000
    const blockedPoke = await rt.handlePoke({
      surface: 'qq_dm',
      senderId: peerId,
      targetId: asQqUserId('123456'),
      receivedAtMs: clockMs,
    })
    expect(blockedPoke).toMatchObject({ handled: false, reason: 'sender_blocked' })

    // 2. Bilibili surf trigger shares fresh video to Owner QQ and sets shared_to_owner = 1 in SQLite
    const surfRes = await rt.remote.triggerSurfNow()
    expect(surfRes.ok).toBe(true)
    if (surfRes.ok) {
      expect(surfRes.value.surfed).toBe(true)
    }
    const ownerShares = harness.sent.filter(f => f.action === 'send_private_msg')
    expect(ownerShares).toHaveLength(1)
    const surfRow = db.prepare('SELECT shared_to_owner FROM companion_surf_log WHERE video_id = ?').get('BV1Ab411c7XY') as {
      shared_to_owner: number
    }
    expect(surfRow.shared_to_owner).toBe(1)

    // Direct runIdleSurfTick without share callback keeps shared_to_owner = 0
    const directDb = new DatabaseSync(':memory:') as SqlDatabaseLike
    const directLedger = new CompanionSurfLedger(directDb)
    const directTick = await runIdleSurfTick({
      surf: directLedger,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: biliPopularFetch,
      resolveHostIps: async () => ['93.184.216.34'],
      nowMs: clockMs,
    })
    expect(directTick.surfed).toBe(true)
    expect(directTick.sharedToOwner).toBe(false)
    const unsharedRow = directDb.prepare('SELECT shared_to_owner FROM companion_surf_log WHERE video_id = ?').get('BV1Ab411c7XY') as {
      shared_to_owner: number
    }
    expect(unsharedRow.shared_to_owner).toBe(0)

    await rt.dispose()
  })

  it('regression #164-F1: archives prior owner_main chat history on owner rebind and migrates pre-bind owner DMs without split-brain', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerA = asQqUserId('10001')
    const ownerB = asQqUserId('20002')
    let clockMs = 2_000_000
    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') return [{ user_id: 10001, nickname: 'OwnerA', remark: '主人A' }]
      if (action === 'get_group_list') return []
      return { message_id: 701 }
    })

    // Part B first: pre-bind message exchanged with 10001 before binding ownerQq
    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: '',
    }, {
      nowMs: () => clockMs,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    rt.chat.recordMessage({
      scopeKey: `social_dm:qq:${ownerA}`,
      direction: 'in',
      senderId: ownerA,
      senderName: 'OwnerA',
      text: 'PRE_BIND_DM_FROM_A',
      createdAt: clockMs,
    })

    // Bind ownerA -> migrates social_dm:qq:10001 -> owner_main cleanly
    clockMs += 1_000
    const bindA = await rt.remote.saveSettings({ expectedRevision: 1, ownerQq: ownerA })
    expect(bindA.ok).toBe(true)

    const convsA = await rt.remote.listConversations()
    const msgsA = await rt.remote.listMessages({ scopeKey: 'owner_main' })
    expect(convsA.ok).toBe(true)
    expect(msgsA.ok).toBe(true)
    if (convsA.ok && msgsA.ok) {
      const ownerRow = convsA.value.find(c => c.scopeKey === 'owner_main')
      expect(ownerRow?.messageCount).toBe(1)
      expect(ownerRow?.lastMessage).toBe('PRE_BIND_DM_FROM_A')
      expect(msgsA.value.map(m => m.text)).toEqual(['PRE_BIND_DM_FROM_A'])
    }

    // Record secret DM for Owner A and sync contact cache
    clockMs += 1_000
    await rt.remote.syncContacts()
    rt.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'in',
      senderId: ownerA,
      senderName: 'OwnerA',
      text: 'OWNER_A_SECRET_PASSWORD_HINT',
      createdAt: clockMs,
    })

    // Part A: Rebind ownerQq from Owner A -> Owner B archives Owner A DMs & clears owner_main cache
    clockMs += 1_000
    const rebindB = await rt.remote.saveSettings({ expectedRevision: 2, ownerQq: ownerB })
    expect(rebindB.ok).toBe(true)

    const convsB = await rt.remote.listConversations()
    const msgsB = await rt.remote.listMessages({ scopeKey: 'owner_main' })
    expect(convsB.ok).toBe(true)
    expect(msgsB.ok).toBe(true)
    if (convsB.ok && msgsB.ok) {
      const ownerBRow = convsB.value.find(c => c.scopeKey === 'owner_main')
      expect(ownerBRow?.targetId).toBe(ownerB)
      expect(ownerBRow?.messageCount).toBe(0)
      expect(ownerBRow?.lastMessage).toBe('')
      expect(ownerBRow?.displayName).not.toBe('主人A')
      expect(msgsB.value).toEqual([])
      expect(convsB.value.some(c => c.lastMessage.includes('OWNER_A_SECRET'))).toBe(false)
    }

    // Archived rows remain isolated under archived_owner:qq:10001:*
    const archived = db.prepare("SELECT scope_key, text FROM qq_chat_messages WHERE scope_key LIKE 'archived_owner:qq:10001:%'").all()
    expect(archived).toHaveLength(2)
    await rt.dispose()
  })

  it('regression #164-F3: strips blocked senders from multi-speaker group batches before trigger, prompt, chat log, and @at allowlist', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const stickers = new QqStickerVault(db)
    const surf = new CompanionSurfLedger(db)
    const ownerId = asQqUserId('10001')
    const normalPeer = asQqUserId('20002')
    const blockedPeer = asQqUserId('30003')
    const groupId = asQqGroupId('90001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    memory.setScopeTrustStatus(`social_dm:qq:${blockedPeer}`, 'blocked', 1_100)

    const harness = createActionSocketHarness()
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
    })
    await client.connect()

    const promptsSeen: string[] = []
    let groupReplyMode: 'mention' | 'all' = 'mention'
    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      surf,
      voiceQueue: {
        synthesizeReply: async () => ({
          ok: false, reason: 'empty-speakable', message: 'skip', textOnlyBlocks: [], stickerQueries: [],
        }),
      },
      getClient: () => client,
      getLlm: () => ({
        async generate(req) {
          promptsSeen.push((req.content[0] as { text?: string })?.text ?? '')
          return { text: '[at:30003] [at:20002] 正常回复' }
        },
      }),
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      getBehaviorConfig: () => ({
        autoReplyEnabled: true,
        groupReplyMode,
        allowStrangerPrivate: true,
        pokeBackEnabled: true,
        biliShareToOwnerEnabled: true,
        bubbleHumanizeEnabled: false,
      }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 50_000,
    })

    const normalMsg: InboundQqMessage = {
      messageId: 'mix-1',
      senderId: normalPeer,
      senderNickname: 'Alice',
      surface: 'qq_group',
      groupId,
      text: '今天好困呀',
      isMentionBot: false,
      isReplyToBot: false,
      receivedAtMs: 50_000,
      segments: [{ type: 'text', data: { text: '今天好困呀' } }],
    }
    const blockedMentionMsg: InboundQqMessage = {
      messageId: 'mix-2',
      senderId: blockedPeer,
      senderNickname: 'Troll',
      surface: 'qq_group',
      groupId,
      text: 'BLOCKED_TROLL_PAYLOAD',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 50_100,
      segments: [{ type: 'at', data: { qq: '123456' } }, { type: 'text', data: { text: 'BLOCKED_TROLL_PAYLOAD' } }],
    }
    const principal = resolveQqTurnPrincipal({ messages: [normalMsg, blockedMentionMsg], verifiedOwnerQqId: ownerId })

    // 1. In 'mention' mode, blocked user's @bot CANNOT piggyback-trigger the batch!
    const resMention = await pipeline.processBatch([normalMsg, blockedMentionMsg], principal)
    expect(resMention).toEqual({ action: 'suppressed', reason: 'group_mode_mention_only' })
    expect(promptsSeen).toHaveLength(0)

    // 2. In 'all' mode, blocked user's payload is stripped from prompt & blocked user is excluded from allowedAtQqIds
    groupReplyMode = 'all'
    const resAll = await pipeline.processBatch(
      [{ ...normalMsg, messageId: 'mix-3' }, { ...blockedMentionMsg, messageId: 'mix-4' }],
      principal,
    )
    expect(resAll.action).toBe('replied')
    expect(promptsSeen).toHaveLength(1)
    expect(promptsSeen[0]).toContain('今天好困呀')
    expect(promptsSeen[0]).not.toContain('BLOCKED_TROLL_PAYLOAD')

    const grpFrame = harness.sent.find(f => f.action === 'send_group_msg')
    expect(grpFrame?.params.message).toEqual([
      { type: 'text', data: { text: ' ' } },
      { type: 'at', data: { qq: '20002' } },
      { type: 'text', data: { text: ' 正常回复' } },
    ])

    pipeline.dispose()
    client.dispose()
  })

  it('regression #164-F4: blocks send_group_poke/send_friend_poke under Panic Silent and blocks self-poke loops', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const harness = createActionSocketHarness()
    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: '10001',
    }, {
      nowMs: () => 3_000_000,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    // Self-poke (senderId === botQq && targetId === botQq) is ignored with zero outbound frames
    const selfPoke = await rt.handlePoke({
      surface: 'qq_group',
      senderId: asQqUserId('123456'),
      targetId: asQqUserId('123456'),
      groupId: asQqGroupId('90001'),
      receivedAtMs: 3_000_000,
    })
    expect(selfPoke).toEqual({ handled: false, reason: 'self_poke', pokedBack: false })
    expect(harness.sent).toHaveLength(0)

    // Panic Silent blocks send_group_poke & send_friend_poke aliases too
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => harness.socket,
    })
    await client.connect()
    client.setSilentLatch(true)
    await expect(client.callAction('send_group_poke', { group_id: 90001, user_id: 20002 })).rejects.toThrow('PANIC_SILENT_ACTIVE')
    await expect(client.callAction('send_friend_poke', { user_id: 20002 })).rejects.toThrow('PANIC_SILENT_ACTIVE')
    client.dispose()
    await rt.dispose()
  })

  it('regression: omitted or throwing ctx.emit in onTokenUsage never aborts a succeeded QQ LLM reply', async () => {
    const runCase = async (
      emit?: (event: string, ...args: unknown[]) => void,
    ): Promise<{ readonly texts: string[]; readonly warns: string[] }> => {
      const db = new DatabaseSync(':memory:') as SqlDatabaseLike
      const harness = createActionSocketHarness()
      const warns: string[] = []
      const ctx: DshHostContextLike = {
        avenloCoreDb: db,
        ...(emit ? { emit } : {}),
        logger: () => ({ warn: (msg: string) => { warns.push(msg) } }),
        get: (name: string) => {
          if (name !== 'llm') return undefined
          return {
            prepareCall: () => ({
              provider: 'mock',
              model: 'mock-chat',
              stream: async function* () {
                yield { type: 'text-delta', text: '正常回复内容' }
                yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 } }
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
            }),
          }
        },
      }
      const rt = createAvenloQqRuntime(ctx, {
        onebotWsUrl: 'ws://127.0.0.1:3001',
        botQqId: '123456',
        ownerQqId: '10001',
      }, {
        nowMs: () => 4_000_000,
        sleep: async () => {},
        createSocket: async () => harness.socket,
      })
      await rt.connectGateway()
      harness.emitFrame({
        post_type: 'message',
        message_type: 'private',
        message_id: 'p-emit-guard-1',
        user_id: 10001,
        sender: { nickname: 'Owner' },
        message: [{ type: 'text', data: { text: '你好' } }],
      })
      await new Promise(resolve => setTimeout(resolve, 40))
      const texts = harness.sent
        .filter(f => f.action === 'send_private_msg')
        .map(f => JSON.stringify(f.params.message))
      await rt.dispose()
      expect(warns.every(w => !w.includes('turn LLM failed'))).toBe(true)
      return { texts, warns }
    }

    const noEmit = await runCase(undefined)
    expect(noEmit.texts).toHaveLength(1)
    expect(noEmit.texts[0]).toContain('正常回复内容')
    expect(noEmit.texts[0]).not.toContain('模型服务暂时出错')
    expect(noEmit.warns).toEqual([])

    const throwingEmit = await runCase(() => {
      throw new Error('token-usage listener boom')
    })
    expect(throwingEmit.texts).toHaveLength(1)
    expect(throwingEmit.texts[0]).toContain('正常回复内容')
    expect(throwingEmit.texts[0]).not.toContain('模型服务暂时出错')
    expect(throwingEmit.warns.some(w => w.includes('token usage emit skipped: token-usage listener boom'))).toBe(true)
  })
})
