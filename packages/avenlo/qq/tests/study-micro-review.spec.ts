import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createQqProactiveDeliveryController } from '../src/proactive-delivery.ts'
import {
  asQqGroupId,
  asQqUserId,
  createQqOwnerAgentBridge,
  createQqTurnPipeline,
  deliverQqStudyMicroNudge,
  expandAuthenticatedOwnerStudyBatch,
  formatQqStudyMicroPrompt,
  parseQqStudyCommand,
  QqChatService,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  type AttentionFocusState,
  type DshHostContextLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type QqDeliveryTarget,
  type SqlDatabaseLike,
  type StructuralAgentUserMessage,
  type StructuralBridgeAgent,
} from '../src/runtime.ts'
import { createQqVoiceQueue } from '../src/voice-queue.ts'

function createStubClient(
  sentPrivate: Array<{ readonly userId: string; readonly text: string }>,
  sentGroup: string[] = [],
): QqOneBotClient {
  return new (class extends QqOneBotClient {
    override get status(): 'connected' {
      return 'connected'
    }
    override async sendPrivateMsg(userId: string, message: readonly Record<string, unknown>[]): Promise<Record<string, unknown>> {
      const text = message
        .map((seg) => {
          const data = seg['data']
          if (typeof data === 'object' && data !== null && 'text' in data && typeof data.text === 'string') {
            return data.text
          }
          return ''
        })
        .join('')
      sentPrivate.push({ userId, text })
      return { message_id: 'm-out-1' }
    }
    override async sendGroupMsg(_groupId: string, message: readonly Record<string, unknown>[]): Promise<Record<string, unknown>> {
      const text = message
        .map((seg) => {
          const data = seg['data']
          if (typeof data === 'object' && data !== null && 'text' in data && typeof data.text === 'string') {
            return data.text
          }
          return ''
        })
        .join('')
      sentGroup.push(text)
      return { message_id: 'g-out-1' }
    }
    override async getMessage(): Promise<null> {
      return null
    }
    override async setInputStatus(): Promise<void> {
      // noop
    }
  })({ wsUrl: 'ws://127.0.0.1:0', selfQqId: '100001' })
}

describe('qq study-micro-review (slash commands, owner isolation, and proactive micro-nudges)', () => {
  it('parses /复习, /复测, and /study commands with optional topic filter and rejects non-commands or prefix collisions', () => {
    expect(parseQqStudyCommand('/复习')).toEqual({ matched: true })
    expect(parseQqStudyCommand('/复测')).toEqual({ matched: true })
    expect(parseQqStudyCommand('/study')).toEqual({ matched: true })
    expect(parseQqStudyCommand('  /STUDY   Bayes Theorem  ')).toEqual({
      matched: true,
      topicFilter: 'Bayes Theorem',
    })
    expect(parseQqStudyCommand('/复习 贝叶斯')).toEqual({
      matched: true,
      topicFilter: '贝叶斯',
    })
    expect(parseQqStudyCommand('/复测：线性代数 特征值')).toEqual({
      matched: true,
      topicFilter: '线性代数 特征值',
    })

    // Scrubs accidental credentials from topicFilter
    const scrubbed = parseQqStudyCommand('/study OAuth ghp_abcdefghijklmnopqrstuvwxyz123456')
    expect(scrubbed).toEqual({ matched: true, topicFilter: 'OAuth' })
    const nestedJsonCmd = parseQqStudyCommand('/study {"a":{"b":1},"password":"myPassword123"}')
    expect(nestedJsonCmd).toEqual({ matched: true })

    // Rejects non-command text and prefix collisions
    expect(parseQqStudyCommand('复习 贝叶斯')).toEqual({ matched: false })
    expect(parseQqStudyCommand('/studying math')).toEqual({ matched: false })
    expect(parseQqStudyCommand('/复习一下')).toEqual({ matched: false })
    expect(parseQqStudyCommand('/do 复习')).toEqual({ matched: false })
    expect(parseQqStudyCommand('今天想 /study')).toEqual({ matched: false })
  })

  it('expands study micro-review prompts with due_study_only search, anti-sycophancy rubric, and avenlo_memory_study_review', () => {
    const general = formatQqStudyMicroPrompt()
    expect(general).toContain('avenlo_memory_search')
    expect(general).toContain('due_study_only: true')
    expect(general).toContain('avenlo_memory_study_review')
    expect(general).toMatch(/严禁迎合|不迎合/u)

    const filtered = formatQqStudyMicroPrompt('贝叶斯')
    expect(filtered).toContain('贝叶斯')
    expect(filtered).toContain('due_study_only: true')
    expect(filtered).toContain('topic: "贝叶斯"')
    expect(filtered).toContain('avenlo_memory_study_review')
  })

  it('expands /复习 ONLY for authenticated owner DMs and strictly blocks stranger DMs and group chats', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const ownerId = asQqUserId('900001')
    const strangerId = asQqUserId('900002')
    const groupId = asQqGroupId('800001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_700_000_000_000)

    const capturedPrompts: string[] = []
    const llm: DshLlmServiceLike = {
      available: true,
      listProviders: () => [{ id: 'mock' }],
      async *stream(params) {
        const last = params.messages[params.messages.length - 1]
        const text = (last?.content ?? [])
          .map((part) => {
            if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') {
              return part.text
            }
            return ''
          })
          .join('\n')
        capturedPrompts.push(text)
        yield { type: 'text', text: '来考你一道贝叶斯：先验和似然分别代表什么？' }
      },
    }
    const sentPrivate: Array<{ readonly userId: string; readonly text: string }> = []
    const sentGroup: string[] = []
    const client = createStubClient(sentPrivate, sentGroup)
    const stickers = new QqStickerVault(db)
    const voiceQueue = createQqVoiceQueue({
      voiceSignature: () => 'test:1',
      synthesizeSegmentToPcm24k: async () => Buffer.alloc(4),
    })

    const pipeline = createQqTurnPipeline({
      memory,
      stickers,
      voiceQueue,
      getClient: () => client,
      getLlm: () => llm,
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'mock', model: 'mock-chat' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 1_700_000_001_000,
    })

    // 1. Authenticated owner DM -> expands `/复习 贝叶斯` into micro-review instruction
    const ownerMsg: InboundQqMessage = {
      messageId: 'm-owner-1',
      senderId: ownerId,
      senderNickname: '主人',
      surface: 'qq_dm',
      text: '/复习 贝叶斯',
      isMentionBot: false,
      isReplyToBot: false,
      receivedAtMs: 1_700_000_001_000,
      segments: [{ type: 'text', data: { text: '/复习 贝叶斯' } }],
    }
    const ownerPrincipal = resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId })
    const ownerRes = await pipeline.processBatch([ownerMsg], ownerPrincipal)
    expect(ownerRes.action).toBe('replied')
    expect(capturedPrompts[0]).toContain('贝叶斯')
    expect(capturedPrompts[0]).toContain('FSRS-6')
    expect(capturedPrompts[0]).toContain('连接桌面会话')
    expect(capturedPrompts[0]).not.toContain('avenlo_memory_search')
    expect(capturedPrompts[0]).not.toContain('avenlo_memory_study_review')
    expect(capturedPrompts[0]).not.toContain('due_study_only')

    // 2. Stranger DM -> MUST NOT expand `/复习 贝叶斯` (preserves 3-tier MemoryLens isolation)
    const strangerMsg: InboundQqMessage = {
      messageId: 'm-stranger-1',
      senderId: strangerId,
      senderNickname: '路人',
      surface: 'qq_dm',
      text: '/复习 贝叶斯',
      isMentionBot: false,
      isReplyToBot: false,
      receivedAtMs: 1_700_000_002_000,
      segments: [{ type: 'text', data: { text: '/复习 贝叶斯' } }],
    }
    const strangerPrincipal = resolveQqTurnPrincipal({ messages: [strangerMsg], verifiedOwnerQqId: ownerId })
    expect(expandAuthenticatedOwnerStudyBatch({
      batch: [strangerMsg],
      principal: strangerPrincipal,
      verifiedOwnerQqId: ownerId,
    })).toBeNull()
    const strangerRes = await pipeline.processBatch([strangerMsg], strangerPrincipal)
    expect(strangerRes.action).toBe('replied')
    expect(capturedPrompts[1]).not.toContain('avenlo_memory_search')
    expect(capturedPrompts[1]).not.toContain('due_study_only')

    // 3. Group chat (even from owner's QQ ID!) -> MUST NOT expand `/复习 贝叶斯`
    const groupMsg: InboundQqMessage = {
      messageId: 'm-group-1',
      senderId: ownerId,
      senderNickname: '主人',
      surface: 'qq_group',
      groupId,
      text: '/复习 贝叶斯',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 1_700_000_003_000,
      segments: [{ type: 'text', data: { text: '/复习 贝叶斯' } }],
    }
    const groupPrincipal = resolveQqTurnPrincipal({ messages: [groupMsg], verifiedOwnerQqId: ownerId })
    expect(expandAuthenticatedOwnerStudyBatch({
      batch: [groupMsg],
      principal: groupPrincipal,
      verifiedOwnerQqId: ownerId,
    })).toBeNull()
    const groupRes = await pipeline.processBatch([groupMsg], groupPrincipal)
    expect(groupRes.action).toBe('replied')
    expect(capturedPrompts[2]).not.toContain('avenlo_memory_search')
    expect(capturedPrompts[2]).not.toContain('avenlo_memory_study_review')

    pipeline.dispose()
  })

  it('delivers daily-deduped QQ study micro-nudges honoring qq_delivery_leases, silent latch, active voice call, and secret scrubbing', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const ownerId = asQqUserId('900001')
    const nowMs = Date.UTC(2026, 6, 15, 10, 0, 0)
    memory.bindVerifiedOwner(ownerId, 'Owner', nowMs)

    const sentPrivate: Array<{ readonly userId: string; readonly text: string }> = []
    const client = createStubClient(sentPrivate)
    let silentLatch = false
    let activeCall = false
    let focusLevel: AttentionFocusState = 'L3_DEEP_IDLE'
    const target: QqDeliveryTarget = 'qq_owner_dm'

    const controller = createQqProactiveDeliveryController({
      memory,
      getClient: () => client,
      getActiveDeliveryTarget: () => target,
      isSilentLatchActive: () => silentLatch,
      isDisposed: () => false,
      getArbiterFromCtx: () => ({
        getFocusLevel: () => focusLevel,
        afkDurationMs: () => 40 * 60_000,
      }),
      getVoicePresence: () => ({
        hasActiveCall: () => activeCall,
      }),
      nowMs: () => nowMs,
    })

    // 1. Delivers once and scrubs secrets from topic/errorTag
    const first = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-1',
      topic: 'TCP 三次握手 ghp_abcdefghijklmnopqrstuvwxyz123456',
      errorTag: 'sk-secret1234567890 半连接队列',
      nowMs,
    })
    expect(first).toEqual({
      delivered: true,
      surface: 'qq_owner_dm',
      eventKey: 'qq-study-review:2026-07-15:study-qq-1',
    })
    expect(sentPrivate).toHaveLength(1)
    expect(sentPrivate[0]?.text).toContain('TCP 三次握手')
    expect(sentPrivate[0]?.text).toContain('半连接队列')
    expect(sentPrivate[0]?.text).not.toMatch(/ghp_|sk-/iu)

    const nestedJsonNudge = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-json',
      topic: '{"a":{"b":1},"password":"myPassword123"}',
      errorTag: '{"x":{"y":2},"token":"tokSecret999"}',
      nowMs,
    })
    expect(nestedJsonNudge).toEqual({
      delivered: true,
      surface: 'qq_owner_dm',
      eventKey: 'qq-study-review:2026-07-15:study-qq-json',
    })
    expect(sentPrivate[1]?.text).not.toContain('myPassword123')
    expect(sentPrivate[1]?.text).not.toContain('tokSecret999')
    expect(sentPrivate[1]?.text).toContain('微复测')

    // 2. Duplicate on the same day is deduplicated by qq_delivery_leases
    const dup = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-1',
      topic: 'TCP 三次握手',
      nowMs: nowMs + 60_000,
    })
    expect(dup).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'qq-study-review:2026-07-15:study-qq-1',
      reason: 'already_delivered_on_sibling_surface',
    })
    expect(sentPrivate).toHaveLength(2)

    // 3. Silent latch blocks delivery cleanly
    silentLatch = true
    const silentRes = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-2',
      topic: '红黑树',
      nowMs,
    })
    expect(silentRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'qq-study-review:2026-07-15:study-qq-2',
      reason: 'silent_latch_active',
    })

    // 4. Active voice call blocks delivery cleanly
    silentLatch = false
    activeCall = true
    const callRes = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-3',
      topic: '红黑树',
      nowMs,
    })
    expect(callRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'qq-study-review:2026-07-15:study-qq-3',
      reason: 'active_realtime_voice_call',
    })

    // 5. L0 coding flow blocks delivery cleanly
    activeCall = false
    focusLevel = 'L0_CODING_FLOW'
    const flowRes = await deliverQqStudyMicroNudge(controller, {
      id: 'study-qq-4',
      topic: '红黑树',
      nowMs,
    })
    expect(flowRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'qq-study-review:2026-07-15:study-qq-4',
      reason: 'l0_coding_flow_100pct_silence',
    })
    expect(sentPrivate).toHaveLength(2)
    expect(target).toBe('qq_owner_dm')

    controller.dispose()
  })

  it('dispatches /复习 to open desktop root agent via QqOwnerAgentBridge for owner DM and falls back when no session is open', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const ownerId = asQqUserId('900001')
    const nowMs = Date.UTC(2026, 6, 16, 10, 0, 0)
    memory.bindVerifiedOwner(ownerId, 'Owner', nowMs)

    const sentPrivate: Array<{ readonly userId: string; readonly text: string }> = []
    const client = createStubClient(sentPrivate)
    const rateLimiter = new QqOutboundRateLimiter({ nowMs: () => nowMs })
    const chat = new QqChatService({
      sql: db,
      memory,
      rateLimiter,
      getClient: () => client,
      getBotQq: () => '100001',
      isSilent: () => false,
      nowMs: () => nowMs,
    })

    const followups: StructuralAgentUserMessage[] = []
    const fakeAgent: StructuralBridgeAgent = {
      id: 'root-study-1',
      status: 'idle',
      session: { id: 'root-study-1', seq: 0, header: { id: 'root-study-1', origin: 'user' } },
      followup(msg) { followups.push(msg) },
      cancel() {},
    }
    let openAgents: StructuralBridgeAgent[] = []
    const hostCtx: DshHostContextLike = {
      avenloCoreDb: db,
      get: key => (key === 'agents' ? { list: () => openAgents } : undefined),
    }

    const bridge = createQqOwnerAgentBridge({
      ctx: hostCtx,
      memory,
      chat,
      getClient: () => client,
      getMode: () => 'explicit',
      getPreferredSessionId: () => null,
      getBotQq: () => '100001',
      getSelfName: () => 'Avenlo',
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => nowMs,
    })

    const ownerMsg: InboundQqMessage = {
      messageId: 'm-bridge-study-1',
      senderId: ownerId,
      senderNickname: '主人',
      surface: 'qq_dm',
      text: '/复习 贝叶斯',
      isMentionBot: false,
      isReplyToBot: false,
      receivedAtMs: nowMs,
      segments: [{ type: 'text', data: { text: '/复习 贝叶斯' } }],
    }
    const principal = resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: ownerId })

    // No open desktop session -> returns handled: false so turn-pipeline fallback can still answer
    const noSession = await bridge.tryHandleOwnerBatch([ownerMsg], principal)
    expect(noSession).toEqual({ handled: false })

    // Open desktop root session -> dispatches expanded study micro-review instruction
    openAgents = [fakeAgent]
    const dispatched = await bridge.tryHandleOwnerBatch([ownerMsg], principal)
    expect(dispatched.handled).toBe(true)
    expect(followups).toHaveLength(1)
    const sentPrompt = followups[0]?.content[0]?.text ?? ''
    expect(sentPrompt).toContain('avenlo_memory_search')
    expect(sentPrompt).toContain('due_study_only: true')
    expect(sentPrompt).toContain('贝叶斯')
    expect(sentPrompt).toContain('avenlo_memory_study_review')

    bridge.dispose()
  })
})
