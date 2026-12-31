import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  createAvenloQqRuntime,
  createQqCompanionUiRemote,
  createQqOwnerAgentBridge,
  extractPureAssistantText,
  isClearComputerWorkIntent,
  QqChatService,
  QqCompanionUiService,
  QqConfigStore,
  QqMemoryAdapter,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  splitReplyIntoQqChunks,
  GUI_TAKEOVER_DENIED_TOOLS,
  QQ_BRIDGE_DENIED_TOOLS,
  QQ_LIST_CONTACTS_TOOL_NAME,
  QQ_SEND_TOOL_NAME,
  type DshHostContextLike,
  type InboundQqMessage,
  type QqOwnerAgentMode,
  type SqlDatabaseLike,
  type StructuralAgentUserMessage,
  type StructuralBridgeAgent,
  type StructuralSessionEvent,
  type WebSocketLike,
} from '../src/runtime.ts'

class FakeOneBotSocket extends EventEmitter implements WebSocketLike {
  readyState = 1
  readonly sentFrames: Array<Record<string, unknown>> = []
  readonly privateTexts: Array<{ readonly userId: string; readonly text: string }> = []

  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown>
    this.sentFrames.push(parsed)
    const action = typeof parsed.action === 'string' ? parsed.action : ''
    const echo = typeof parsed.echo === 'string' ? parsed.echo : ''
    const params = (typeof parsed.params === 'object' && parsed.params !== null ? parsed.params : {}) as Record<string, unknown>
    if (action === 'send_private_msg') {
      const msg: readonly unknown[] = Array.isArray(params.message) ? params.message : []
      const text = msg
        .map((seg) => {
          if (typeof seg !== 'object' || seg === null || !('data' in seg)) return ''
          const data: unknown = Reflect.get(seg, 'data')
          if (typeof data !== 'object' || data === null) return ''
          const txt: unknown = Reflect.get(data, 'text')
          return typeof txt === 'string' ? txt : ''
        })
        .join('')
      const userId = typeof params.user_id === 'string' || typeof params.user_id === 'number'
        ? String(params.user_id)
        : ''
      this.privateTexts.push({ userId, text })
    }
    if (echo) {
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 'ob-1' }, echo }))
      })
    }
  }

  close(): void {
    this.readyState = 3
    this.emit('close')
  }

  pushInbound(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload))
  }
}

interface MockDesktopAgentHandle {
  readonly agent: StructuralBridgeAgent
  readonly followups: StructuralAgentUserMessage[]
  readonly steers: StructuralAgentUserMessage[]
  readonly cancels: Array<{ readonly kind: string; readonly reason?: string }>
  readonly restrictCalls: Array<{ readonly deny?: readonly string[]; readonly allow?: readonly string[] }>
  readonly activeRestrictedTools: () => string[]
  readonly restrictReleaseCount: () => number
  readonly guardActive: () => boolean
  readonly guardChecks: (toolName: string) => string | undefined
  readonly guardOptions: () => { readonly recheckAtDispatch?: boolean; readonly recheckBeforeOutput?: boolean } | undefined
  readonly subscriberCount: () => number
  setStatus(status: 'idle' | 'running'): void
  setSteerError(error: Error | null): void
  claimInboxMessage(messageId: string): StructuralAgentUserMessage | undefined
  discardInboxMessage(messageId: string): StructuralAgentUserMessage | undefined
  emitCordisEvent(eventName: string, ...args: unknown[]): void
  emitEvent(event: StructuralSessionEvent): void
}

function createMockDesktopAgent(opts: {
  readonly id: string
  readonly title?: string
  readonly cwd?: string
  readonly origin?: string
  readonly lastActiveAtMs?: number
  readonly initialStatus?: 'idle' | 'running'
  readonly withInbox?: boolean
  readonly restrictThrowsScopedError?: boolean
  readonly scopedUnknownTools?: readonly string[]
  readonly onFollowup?: (msg: StructuralAgentUserMessage, handle: MockDesktopAgentHandle) => void
  readonly onSteer?: (msg: StructuralAgentUserMessage, handle: MockDesktopAgentHandle) => void
}): MockDesktopAgentHandle {
  let status: 'idle' | 'running' = opts.initialStatus ?? 'idle'
  let steerError: Error | null = null
  let restrictReleases = 0
  let activeGuard: ((exec: { readonly name?: string }) => string | undefined) | null = null
  let lastGuardOptions: { readonly recheckAtDispatch?: boolean; readonly recheckBeforeOutput?: boolean } | undefined
  const listeners = new Set<(event: StructuralSessionEvent) => void>()
  const cordisListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const events: StructuralSessionEvent[] = []
  const followups: StructuralAgentUserMessage[] = []
  const steers: StructuralAgentUserMessage[] = []
  const cancels: Array<{ readonly kind: string; readonly reason?: string }> = []
  const restrictCalls: Array<{ readonly deny?: readonly string[]; readonly allow?: readonly string[] }> = []
  const activeRestrictions = new Map<number, readonly string[]>()
  let nextRestrictId = 1
  const nextStepQueue: StructuralAgentUserMessage[] = []
  const nextTurnQueue: StructuralAgentUserMessage[] = []
  const unknownGlobalToolSet = new Set<string>(
    opts.scopedUnknownTools
      ?? (opts.restrictThrowsScopedError ? [QQ_SEND_TOOL_NAME, QQ_LIST_CONTACTS_TOOL_NAME] : []),
  )

  const removeFromQueues = (messageId: string): StructuralAgentUserMessage | undefined => {
    const stepIdx = nextStepQueue.findIndex(m => m.id === messageId)
    if (stepIdx >= 0) return nextStepQueue.splice(stepIdx, 1)[0]
    const turnIdx = nextTurnQueue.findIndex(m => m.id === messageId)
    if (turnIdx >= 0) return nextTurnQueue.splice(turnIdx, 1)[0]
    return undefined
  }

  const emitCordisEvent = (eventName: string, ...args: unknown[]): void => {
    const set = cordisListeners.get(eventName)
    if (!set) return
    for (const listener of [...set]) listener(...args)
  }

  const agent: StructuralBridgeAgent = {
    id: opts.id,
    get status() {
      return status
    },
    ...(opts.withInbox
      ? {
        inbox: {
          get nextStep() {
            return [...nextStepQueue]
          },
          get nextTurn() {
            return [...nextTurnQueue]
          },
        },
      }
      : {}),
    session: {
      id: opts.id,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.lastActiveAtMs !== undefined ? { lastActiveAtMs: opts.lastActiveAtMs } : {}),
      header: {
        id: opts.id,
        createdAt: opts.lastActiveAtMs ?? 1_000,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
      },
      get seq() {
        return events.length
      },
      events,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    ctx: {
      on(eventName, listener) {
        let set = cordisListeners.get(eventName)
        if (!set) {
          set = new Set()
          cordisListeners.set(eventName, set)
        }
        set.add(listener)
        return () => {
          set.delete(listener)
        }
      },
      tools: {
        restrict(filter) {
          restrictCalls.push(filter)
          const bad = (filter.deny ?? []).filter(name => unknownGlobalToolSet.has(name))
          if (bad.length > 0) {
            throw new Error(`tools.restrict() names unknown global tool ${bad.map(n => `"${n}"`).join(', ')}`)
          }
          const restrictId = nextRestrictId++
          activeRestrictions.set(restrictId, [...(filter.deny ?? [])])
          let released = false
          return () => {
            if (!released) {
              released = true
              activeRestrictions.delete(restrictId)
              restrictReleases += 1
            }
          }
        },
        guard(fn, guardOpts) {
          activeGuard = fn
          lastGuardOptions = guardOpts
          return () => {
            if (activeGuard === fn) activeGuard = null
          }
        },
      },
    },
    followup(message) {
      followups.push(message)
      if (opts.withInbox) nextTurnQueue.push(message)
      status = 'running'
      opts.onFollowup?.(message, handle)
    },
    steer(message) {
      if (steerError) throw steerError
      steers.push(message)
      if (opts.withInbox) nextStepQueue.push(message)
      status = 'running'
      opts.onSteer?.(message, handle)
    },
    cancel(cause) {
      cancels.push(cause)
      if (opts.withInbox) {
        const cleared = [...nextStepQueue.splice(0), ...nextTurnQueue.splice(0)]
        for (const msg of cleared) emitCordisEvent('agent/inbox/discarded', { agent, message: msg })
      }
      status = 'idle'
    },
  }

  const handle: MockDesktopAgentHandle = {
    agent,
    followups,
    steers,
    cancels,
    restrictCalls,
    activeRestrictedTools: () => [...new Set([...activeRestrictions.values()].flat())].sort(),
    restrictReleaseCount: () => restrictReleases,
    guardActive: () => activeGuard !== null,
    guardChecks: (toolName: string) => activeGuard?.({ name: toolName }),
    guardOptions: () => lastGuardOptions,
    subscriberCount: () => listeners.size,
    setStatus(next) {
      status = next
    },
    setSteerError(error) {
      steerError = error
    },
    claimInboxMessage(messageId) {
      return removeFromQueues(messageId)
    },
    discardInboxMessage(messageId) {
      const removed = removeFromQueues(messageId)
      if (removed) emitCordisEvent('agent/inbox/discarded', { agent, message: removed })
      return removed
    },
    emitCordisEvent,
    emitEvent(event) {
      const enriched: StructuralSessionEvent = {
        ...event,
        seq: event.seq ?? events.length,
        time: event.time ?? Date.now(),
      }
      events.push(enriched)
      if (enriched.type === 'turn/end') status = 'idle'
      for (const listener of [...listeners]) listener(enriched)
    },
  }
  return handle
}

function makeOwnerDmMsg(text: string, overrides: Partial<InboundQqMessage> = {}): InboundQqMessage {
  return {
    messageId: overrides.messageId ?? `m-${Math.random().toString(36).slice(2, 8)}`,
    senderId: overrides.senderId ?? asQqUserId('10001'),
    senderNickname: overrides.senderNickname ?? '主人',
    surface: overrides.surface ?? 'qq_dm',
    ...(overrides.groupId ? { groupId: overrides.groupId } : {}),
    text,
    isMentionBot: overrides.isMentionBot ?? true,
    isReplyToBot: overrides.isReplyToBot ?? false,
    receivedAtMs: overrides.receivedAtMs ?? 10_000,
    segments: overrides.segments ?? [{ type: 'text', data: { text } }],
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

describe('qq-agent-bridge unit helpers', () => {
  it('classifies clear computer work intents vs casual companion chitchat accurately', () => {
    expect(isClearComputerWorkIntent('帮我跑一下单测')).toBe(true)
    expect(isClearComputerWorkIntent('查一下 D:\\project\\Avenlo\\README.md 的内容')).toBe(true)
    expect(isClearComputerWorkIntent('看看 packages/avenlo/qq/src/index.ts 报错原因')).toBe(true)
    expect(isClearComputerWorkIntent('pnpm test 挂了帮我修一下')).toBe(true)
    expect(isClearComputerWorkIntent('整理一下桌面的报告文档')).toBe(true)
    expect(isClearComputerWorkIntent('please fix the build error')).toBe(true)

    expect(isClearComputerWorkIntent('早安呀，昨晚睡得好吗')).toBe(false)
    expect(isClearComputerWorkIntent('抱抱亲亲举高高')).toBe(false)
    expect(isClearComputerWorkIntent('发条语音给我听听嘛')).toBe(false)
    expect(isClearComputerWorkIntent('帮我找个可爱的表情包')).toBe(false)
    expect(isClearComputerWorkIntent('今天写代码好累啊想睡觉')).toBe(false)
    expect(isClearComputerWorkIntent('晚上吃火锅还是烧烤')).toBe(false)
    // Casual tech / reflection chat must NEVER trigger auto mode
    expect(isClearComputerWorkIntent('我今天学了一点python感觉好有意思')).toBe(false)
    expect(isClearComputerWorkIntent('那个node后端写得我头疼')).toBe(false)
    expect(isClearComputerWorkIntent('看看我的桌面好看吗')).toBe(false)
    expect(isClearComputerWorkIntent('去吃点东西吧，今天代码写累了')).toBe(false)
    expect(isClearComputerWorkIntent('我刚刚看完了readme.md写得真清楚')).toBe(false)
    expect(isClearComputerWorkIntent('把今天项目聊得咋样了说说')).toBe(false)
    expect(isClearComputerWorkIntent('你觉得我这个git提交习惯怎么样')).toBe(false)
  })

  it('extracts ONLY pure text from assistant/message without tool-call blocks or reasoning leaks', () => {
    expect(extractPureAssistantText([
      { type: 'reasoning', text: 'secret chain of thought' },
      { type: 'tool-call', id: 'tc-1', name: 'bash', arguments: '{"cmd":"rm -rf"}' },
      { type: 'text', text: 'calling bash now' },
    ])).toBeNull()

    expect(extractPureAssistantText([
      { type: 'reasoning', text: 'internal reasoning hidden' },
      { type: 'text', text: '全部 12 项单测都通过啦。' },
    ])).toBe('全部 12 项单测都通过啦。')

    expect(extractPureAssistantText([
      { type: 'reasoning', text: 'only thinking' },
    ])).toBeNull()
  })

  it('splits long replies into <=600-char surrogate-safe chunks capped at 4 chunks', () => {
    const emojiBlock = '测试结果🎉'.repeat(180)
    const chunks = splitReplyIntoQqChunks(emojiBlock, 600, 4)
    expect(chunks.length).toBeLessThanOrEqual(4)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(600)
      // Verify no lone surrogate at boundary.
      const lastCode = chunk.charCodeAt(chunk.length - 1)
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
    }
    const huge = '这是一段很长的构建输出说明。'.repeat(260)
    const capped = splitReplyIntoQqChunks(huge, 600, 4)
    expect(capped).toHaveLength(4)
    expect(capped[3]).toContain('请在电脑端会话查看完整结果')
    expect(capped[3]!.length).toBeLessThanOrEqual(600)
  })
})

describe('QqOwnerAgentBridge core security, routing, locking, timers, and cancellation', () => {
  function setupHarness(opts: {
    readonly mode?: QqOwnerAgentMode
    readonly preferredSessionId?: string | null
    readonly agents?: readonly StructuralBridgeAgent[]
    readonly slowNoticeMs?: number
    readonly taskTimeoutMs?: number
    readonly nowMs?: () => number
    readonly silent?: boolean
  } = {}) {
    const db: SqlDatabaseLike = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(db)
    const ownerQq = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerQq, '主人', 1_000)

    let mode: QqOwnerAgentMode = opts.mode ?? 'explicit'
    let preferredSessionId: string | null = opts.preferredSessionId ?? null
    let silent = opts.silent ?? false
    let disposed = false
    const socket = new FakeOneBotSocket()
    const client = {
      status: 'connected' as const,
      async sendPrivateMsg(userId: string, segments: readonly Record<string, unknown>[]) {
        socket.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: userId, message: segments } }))
        return { message_id: 'm-out' }
      },
    }
    const rateLimiter = new QqOutboundRateLimiter()
    const chat = new QqChatService({
      sql: db,
      memory,
      rateLimiter,
      getClient: () => null,
      getBotQq: () => '99999',
      getOwnerQqFallback: () => ownerQq,
      isSilent: () => silent,
    })
    const liveAgents = [...(opts.agents ?? [])]
    const agentsRegistry = {
      roots: () => liveAgents,
      get: (id: string) => liveAgents.find(a => a.id === id),
    }
    const ctx: DshHostContextLike = {
      avenloCoreDb: db,
      get(key: string) {
        if (key === 'agents') return agentsRegistry
        return undefined
      },
    }
    const bridge = createQqOwnerAgentBridge({
      ctx,
      memory,
      chat,
      getClient: () => client as never,
      getMode: () => mode,
      getPreferredSessionId: () => preferredSessionId,
      getBotQq: () => '99999',
      getSelfName: () => 'Avenlo',
      isSilent: () => silent,
      isDisposed: () => disposed,
      slowNoticeMs: opts.slowNoticeMs ?? 1_500,
      taskTimeoutMs: opts.taskTimeoutMs ?? 180_000,
      ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
    })
    cleanups.push(() => { bridge.dispose() })

    return {
      db,
      memory,
      chat,
      socket,
      ownerQq,
      bridge,
      setMode(next: QqOwnerAgentMode) { mode = next },
      setPreferredSessionId(next: string | null) { preferredSessionId = next },
      setSilent(next: boolean) {
        silent = next
        if (next) bridge.handlePanicSilent()
      },
      setDisposed(next: boolean) { disposed = next },
    }
  }

  it('enforces hard security gate: off mode, group chats, stranger DMs, and unverified principals are physically unreachable', async () => {
    const root = createMockDesktopAgent({ id: 'sess-main', title: '主会话' })
    const h = setupHarness({ mode: 'off', agents: [root.agent] })

    // 1. Mode 'off': normal owner chat falls through, verified owner /do gets honest mode_off reply (with dedup),
    // and non-owner/group /do stays silently unhandled.
    const casualOffMsg = makeOwnerDmMsg('早安呀吃早饭了吗')
    const casualOffPrincipal = resolveQqTurnPrincipal({ messages: [casualOffMsg], verifiedOwnerQqId: h.ownerQq })
    expect(await h.bridge.tryHandleOwnerBatch([casualOffMsg], casualOffPrincipal)).toEqual({ handled: false })
    expect(h.socket.privateTexts).toHaveLength(0)

    const ownerMsg = makeOwnerDmMsg('/do 跑一下单测')
    const ownerPrincipal = resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: h.ownerQq })
    expect(ownerPrincipal.isVerifiedOwner).toBe(true)
    expect(await h.bridge.tryHandleOwnerBatch([ownerMsg], ownerPrincipal)).toEqual({ handled: true, action: 'mode_off' })
    expect(h.socket.privateTexts).toHaveLength(1)
    expect(h.socket.privateTexts[0]?.text).toContain('尚未开启')
    expect(h.socket.privateTexts[0]?.text).toContain('/do')
    expect(await h.bridge.tryHandleOwnerBatch([ownerMsg], ownerPrincipal)).toEqual({ handled: true, action: 'duplicate' })
    expect(h.socket.privateTexts).toHaveLength(1)
    expect(root.followups).toHaveLength(0)

    const offGroupMsg = makeOwnerDmMsg('/do 跑一下单测', { surface: 'qq_group', groupId: asQqGroupId('880011') })
    const offGroupPrincipal = resolveQqTurnPrincipal({ messages: [offGroupMsg], verifiedOwnerQqId: h.ownerQq })
    expect(await h.bridge.tryHandleOwnerBatch([offGroupMsg], offGroupPrincipal)).toEqual({ handled: false })
    const offStrangerMsg = makeOwnerDmMsg('/do 跑一下单测', { senderId: asQqUserId('20002'), senderNickname: '陌生人' })
    const offStrangerPrincipal = resolveQqTurnPrincipal({ messages: [offStrangerMsg], verifiedOwnerQqId: h.ownerQq })
    expect(await h.bridge.tryHandleOwnerBatch([offStrangerMsg], offStrangerPrincipal)).toEqual({ handled: false })
    expect(h.socket.privateTexts).toHaveLength(1)

    // 2. Enable 'auto': group chat & stranger DM are still 100% blocked (even when owner speaks in group)
    h.setMode('auto')
    const groupOwnerMsg = makeOwnerDmMsg('/do 跑一下单测', {
      surface: 'qq_group',
      groupId: asQqGroupId('880011'),
    })
    const groupPrincipal = resolveQqTurnPrincipal({ messages: [groupOwnerMsg], verifiedOwnerQqId: h.ownerQq })
    expect(groupPrincipal.scopeKey).toBe('social_group:qq:880011')
    expect(groupPrincipal.isVerifiedOwner).toBe(false)
    expect(await h.bridge.tryHandleOwnerBatch([groupOwnerMsg], groupPrincipal)).toEqual({ handled: false })

    const strangerMsg = makeOwnerDmMsg('/do 跑一下单测', {
      senderId: asQqUserId('20002'),
      senderNickname: '陌生人',
    })
    const strangerPrincipal = resolveQqTurnPrincipal({ messages: [strangerMsg], verifiedOwnerQqId: h.ownerQq })
    expect(strangerPrincipal.scopeKey).toBe('social_dm:qq:20002')
    expect(strangerPrincipal.isVerifiedOwner).toBe(false)
    expect(await h.bridge.tryHandleOwnerBatch([strangerMsg], strangerPrincipal)).toEqual({ handled: false })

    // Spoofed principal missing isVerifiedOwner === true is rejected
    expect(await h.bridge.tryHandleOwnerBatch([ownerMsg], { ...ownerPrincipal, isVerifiedOwner: false })).toEqual({
      handled: false,
    })
    expect(root.followups).toHaveLength(0)
  })

  it('filters out subagent and avenlo-skydive-* sessions and handles empty desktop cleanly', async () => {
    const subagent = createMockDesktopAgent({ id: 'sess-sub', origin: 'subagent' })
    const skydive = createMockDesktopAgent({ id: 'avenlo-skydive-1234', title: 'Skydive' })
    const realOld = createMockDesktopAgent({ id: 'sess-old', title: '旧会话', lastActiveAtMs: 1_000 })
    const realNew = createMockDesktopAgent({ id: 'sess-new', cwd: 'D:\\project\\Avenlo', lastActiveAtMs: 9_000 })

    const h = setupHarness({
      mode: 'explicit',
      agents: [subagent.agent, skydive.agent, realOld.agent, realNew.agent],
    })

    const sessions = h.bridge.listAvailableSessions()
    expect(sessions.map(s => s.id)).toEqual(['sess-new', 'sess-old'])
    expect(sessions[0]?.label).toContain('Avenlo')
    expect(sessions[1]?.label).toContain('旧会话')

    // Auto-select picks most recently active ('sess-new')
    const msg1 = makeOwnerDmMsg('/干活 检查构建')
    const principal = resolveQqTurnPrincipal({ messages: [msg1], verifiedOwnerQqId: h.ownerQq })
    const out1 = await h.bridge.tryHandleOwnerBatch([msg1], principal)
    expect(out1.handled).toBe(true)
    expect(realNew.followups).toHaveLength(1)
    expect(realNew.followups[0]?.content[0]?.text).toBe('检查构建')
    realNew.emitEvent({
      type: 'user/message',
      data: { id: realNew.followups[0]!.id, role: 'user', content: [{ type: 'text', text: '检查构建' }] },
    })
    realNew.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '构建正常' }] } },
    })
    realNew.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    if (out1.handled) await out1.completion

    // Explicit ownerAgentSessionId overrides auto-select to pick 'sess-old'
    h.setPreferredSessionId('sess-old')
    const msg2 = makeOwnerDmMsg('/work run lint')
    const out2 = await h.bridge.tryHandleOwnerBatch([msg2], principal)
    expect(out2.handled).toBe(true)
    expect(realOld.followups).toHaveLength(1)
    realOld.emitEvent({
      type: 'user/message',
      data: { id: realOld.followups[0]!.id, role: 'user', content: [{ type: 'text', text: 'run lint' }] },
    })
    realOld.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'lint ok' }] } },
    })
    realOld.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    if (out2.handled) await out2.completion

    // No eligible desktop sessions -> honest friendly reply
    const hEmpty = setupHarness({ mode: 'explicit', agents: [subagent.agent, skydive.agent] })
    const emptyMsg = makeOwnerDmMsg('/do 帮我查日志')
    const emptyPrincipal = resolveQqTurnPrincipal({ messages: [emptyMsg], verifiedOwnerQqId: hEmpty.ownerQq })
    const emptyRes = await hEmpty.bridge.tryHandleOwnerBatch([emptyMsg], emptyPrincipal)
    expect(emptyRes).toEqual({ handled: true, action: 'no_session' })
    expect(hEmpty.socket.privateTexts.at(-1)?.text).toContain('电脑端当前没有打开的桌面会话')
  })

  it('handles explicit prefix usage hints, auto vs explicit routing, tools.restrict + tools.guard release in finally, 1.5s slow notice once, and final non-tool-call extraction', async () => {
    vi.useFakeTimers()
    const root = createMockDesktopAgent({ id: 'sess-work', title: '开发会话', restrictThrowsScopedError: true })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 1_500, taskTimeoutMs: 180_000 })
    const ownerPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // Empty /do body -> polite usage hint
    const emptyDo = makeOwnerDmMsg('/do   ')
    expect(await h.bridge.tryHandleOwnerBatch([emptyDo], ownerPrincipal(emptyDo))).toEqual({ handled: true, action: 'usage_hint' })
    expect(h.socket.privateTexts.at(-1)?.text).toContain('/do')

    // In 'explicit' mode, plain work text is NOT intercepted
    const plainWork = makeOwnerDmMsg('帮我跑一下单测')
    expect(await h.bridge.tryHandleOwnerBatch([plainWork], ownerPrincipal(plainWork))).toEqual({ handled: false })

    // Switch to 'auto': casual chat stays false, work intent is intercepted
    h.setMode('auto')
    const casual = makeOwnerDmMsg('早安呀吃早饭了吗')
    expect(await h.bridge.tryHandleOwnerBatch([casual], ownerPrincipal(casual))).toEqual({ handled: false })

    const workMsg = makeOwnerDmMsg('帮我跑一下单测')
    const res = await h.bridge.tryHandleOwnerBatch([workMsg], ownerPrincipal(workMsg))
    expect(res.handled).toBe(true)
    if (!res.handled) return
    expect(res.action).toBe('started')
    expect(h.bridge.getTaskStatus().status).toBe('running')

    // Verify zero tools.restrict mutations (KV-cache safe) and tools.guard with recheckAtDispatch
    expect(root.restrictCalls).toEqual([])
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.guardActive()).toBe(true)
    expect(root.guardOptions()).toEqual({ recheckAtDispatch: true })
    expect(root.guardChecks(QQ_SEND_TOOL_NAME)).toContain('prevent recursion')
    expect(root.guardChecks(QQ_LIST_CONTACTS_TOOL_NAME)).toContain('prevent recursion')
    for (const guiTool of GUI_TAKEOVER_DENIED_TOOLS) {
      expect(root.guardChecks(guiTool)).toContain('Desktop GUI takeover tools are restricted')
    }
    expect(root.guardChecks('bash')).toBeUndefined()
    expect(root.guardChecks('read_file')).toBeUndefined()
    expect(root.guardChecks('grep')).toBeUndefined()

    // Before 1500ms: no slow notice yet
    await vi.advanceTimersByTimeAsync(1_400)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(0)

    // At 1500ms: slow notice fires ONCE (never twice even after more time passes)
    await vi.advanceTimersByTimeAsync(200)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(1)

    // Emit owned user/message, intermediate tool-call step (MUST NOT be sent to QQ), and final pure assistant text
    root.emitEvent({
      type: 'user/message',
      data: { id: root.followups[0]!.id, role: 'user', content: [{ type: 'text', text: '跑全部单测并总结' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'HIDDEN_THINKING_STEP_1' },
            { type: 'text', text: 'INTERMEDIATE_TOOL_STEP_TEXT' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"pnpm test"}' },
          ],
        },
      },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'HIDDEN_THINKING_STEP_2' },
            { type: 'text', text: '全部测试通过，共 42/42 用例成功！' },
          ],
        },
      },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    const finalTask = await res.completion
    expect(finalTask?.status).toBe('completed')
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)
    expect(root.subscriberCount()).toBe(0)

    const replySent = h.socket.privateTexts.at(-1)?.text ?? ''
    expect(replySent).toBe('全部测试通过，共 42/42 用例成功！')
    expect(replySent).not.toContain('HIDDEN_THINKING')
    expect(replySent).not.toContain('INTERMEDIATE_TOOL_STEP_TEXT')
    expect(replySent).not.toContain('pnpm test')

    // History persisted in owner_main chat ledger
    const history = h.chat.listMessages({ scopeKey: 'owner_main', limit: 10 })
    expect(history.ok).toBe(true)
    if (history.ok) {
      expect(history.value.some(m => m.direction === 'out' && m.text.includes('全部测试通过'))).toBe(true)
    }
  })

  it('steers when target agent is already busy and cancels via /cancel, cancelOwnerAgentTask, panic silent, and timeout while always releasing tools.restrict', async () => {
    vi.useFakeTimers()
    const root = createMockDesktopAgent({ id: 'sess-steer', title: '当前工作区', initialStatus: 'running' })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 1_500, taskTimeoutMs: 5_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // 1. Busy agent -> calls agent.steer + sends steer ack
    const steerMsg = makeOwnerDmMsg('/do 顺便把类型检查也跑一下')
    const steerRes = await h.bridge.tryHandleOwnerBatch([steerMsg], mkPrincipal(steerMsg))
    expect(steerRes.handled).toBe(true)
    if (!steerRes.handled) return
    expect(steerRes.action).toBe('steered')
    expect(root.steers).toHaveLength(1)
    expect(root.followups).toHaveLength(0)
    expect(h.socket.privateTexts.at(-1)?.text).toContain('插进当前任务')
    expect(root.restrictReleaseCount()).toBe(0)

    // 2. Owner sends /取消 while running -> calls agent.cancel({ kind: 'user' }), updates status 'cancelled', releases restrict
    const cancelMsg = makeOwnerDmMsg('/取消')
    const cancelRes = await h.bridge.tryHandleOwnerBatch([cancelMsg], mkPrincipal(cancelMsg))
    expect(cancelRes.handled).toBe(true)
    if (cancelRes.handled) expect(cancelRes.action).toBe('cancelled')
    expect(root.cancels).toEqual([{ kind: 'user' }])
    expect(h.bridge.getTaskStatus().status).toBe('cancelled')
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)
    expect(h.socket.privateTexts.at(-1)?.text).toContain('已取消正在执行的电脑任务')

    // 3. Start another task -> cancel via UI cancelOwnerAgentTask()
    root.setStatus('idle')
    const m2 = makeOwnerDmMsg('/agent 检查依赖')
    const r2 = await h.bridge.tryHandleOwnerBatch([m2], mkPrincipal(m2))
    expect(r2.handled).toBe(true)
    const uiCancel = await h.bridge.cancelOwnerAgentTask()
    expect(uiCancel.cancelled).toBe(true)
    expect(uiCancel.task.status).toBe('cancelled')
    expect(root.cancels).toHaveLength(2)
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)

    // Idle cancel returns cancelled: false cleanly
    const idleCancel = await h.bridge.cancelOwnerAgentTask()
    expect(idleCancel.cancelled).toBe(false)
    expect(idleCancel.reason).toBe('idle')

    // 4. Start another task -> timeout cancels agent, sets status 'timeout', releases guard, notifies QQ
    root.setStatus('idle')
    const m3 = makeOwnerDmMsg('/work 跑全量构建')
    const r3 = await h.bridge.tryHandleOwnerBatch([m3], mkPrincipal(m3))
    expect(r3.handled).toBe(true)
    await vi.advanceTimersByTimeAsync(5_100)
    if (r3.handled) await r3.completion
    expect(h.bridge.getTaskStatus().status).toBe('timeout')
    expect(root.cancels).toHaveLength(3)
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)
    expect(h.socket.privateTexts.at(-1)?.text).toContain('自动中止')

    // 5. Start another task -> Panic Silent cancels immediately, releases guard, sends ZERO outbound QQ message
    root.setStatus('idle')
    const countBeforePanic = h.socket.privateTexts.length
    const m4 = makeOwnerDmMsg('/执行 生成报告')
    const r4 = await h.bridge.tryHandleOwnerBatch([m4], mkPrincipal(m4))
    expect(r4.handled).toBe(true)
    h.setSilent(true)
    if (r4.handled) await r4.completion
    expect(h.bridge.getTaskStatus().status).toBe('cancelled')
    expect(root.cancels).toHaveLength(4)
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)
    expect(h.socket.privateTexts.length).toBe(countBeforePanic)
  })

  it('persists ownerAgentMode & ownerAgentSessionId in QqConfigStore, enforces validation, and guards cancelOwnerAgentTask with checkOwner', async () => {
    const db: SqlDatabaseLike = new DatabaseSync(':memory:')
    const store = new QqConfigStore(db)
    const memory = new QqMemoryAdapter(db)
    const stickers = new QqStickerVault(db)
    let isOwner = true

    const config = {
      availability: 'available' as const,
      revision: 1,
      gatewayStatus: () => 'connected' as const,
      botQq: '99999',
      ownerQq: '10001',
      wsUrl: 'ws://127.0.0.1:3001',
      oneBotToken: null,
      activeDeliveryTarget: 'desktop_pet' as const,
      silentLatchActive: false,
      ttsBackend: 'edge-whale' as const,
      ttsVoiceId: 'zh-CN-XiaoyiNeural',
      ttsSpeechRate: 1.15,
      ttsApiKey: null,
      surfEnabled: false,
      ownerAgentMode: 'off' as QqOwnerAgentMode,
      ownerAgentSessionId: null as string | null,
      onSettingsPersisted: () => {
        store.save({
          revision: config.revision,
          wsUrl: config.wsUrl,
          botQq: config.botQq,
          ownerQq: config.ownerQq,
          oneBotToken: config.oneBotToken,
          activeDeliveryTarget: config.activeDeliveryTarget,
          silentLatchActive: config.silentLatchActive,
          ttsBackend: config.ttsBackend,
          ttsVoiceId: config.ttsVoiceId,
          ttsSpeechRate: config.ttsSpeechRate,
          ttsApiKey: config.ttsApiKey,
          doubaoAppId: null,
          surfEnabled: config.surfEnabled,
          ownerAgentMode: config.ownerAgentMode,
          ownerAgentSessionId: config.ownerAgentSessionId,
        })
      },
    }

    const cancelSpy = vi.fn(async () => ({
      cancelled: true,
      reason: 'cancelled',
      task: { status: 'cancelled' as const, taskId: 't-1', summary: 'test' },
    }))
    const remote = createQqCompanionUiRemote({
      config,
      memory,
      stickers,
      isOwnerAuthenticated: () => isOwner,
      getOwnerAgentTaskStatus: () => ({ status: 'running', taskId: 't-1', summary: 'test' }),
      listAvailableAgentSessions: () => [{ id: 'sess-a', label: 'Avenlo · sess-a' }],
      cancelOwnerAgentTask: cancelSpy,
    })

    // Default overview exposes ownerAgent fields cleanly
    const ov0 = await remote.getOverview()
    expect(ov0.ok).toBe(true)
    if (ov0.ok) {
      expect(ov0.value.ownerAgentMode).toBe('off')
      expect(ov0.value.ownerAgentSessionId).toBeNull()
      expect(ov0.value.ownerAgentTask?.status).toBe('running')
      expect(ov0.value.availableAgentSessions).toEqual([{ id: 'sess-a', label: 'Avenlo · sess-a' }])
    }

    // Invalid mode or skydive session ID rejected
    const badMode = await remote.saveSettings({ expectedRevision: 1, ownerAgentMode: 'unsafe' as QqOwnerAgentMode })
    expect(badMode.ok).toBe(false)
    if (!badMode.ok) expect(badMode.fieldErrors?.ownerAgentMode).toBeTruthy()

    const badSession = await remote.saveSettings({ expectedRevision: 1, ownerAgentSessionId: 'avenlo-skydive-99' })
    expect(badSession.ok).toBe(false)
    if (!badSession.ok) expect(badSession.fieldErrors?.ownerAgentSessionId).toBeTruthy()

    // Valid save persists to QqConfigStore
    const saved = await remote.saveSettings({
      expectedRevision: 1,
      ownerAgentMode: 'auto',
      ownerAgentSessionId: 'sess-a',
    })
    expect(saved.ok).toBe(true)
    const loaded = store.load()
    expect(loaded?.ownerAgentMode).toBe('auto')
    expect(loaded?.ownerAgentSessionId).toBe('sess-a')

    // Unauthorized caller blocked on cancelOwnerAgentTask
    isOwner = false
    const denied = await remote.cancelOwnerAgentTask()
    expect(denied).toEqual({ ok: false, code: 'UNAUTHORIZED', message: 'Owner authentication required.' })
    expect(cancelSpy).not.toHaveBeenCalled()

    // Authorized owner succeeds
    isOwner = true
    const okCancel = await remote.cancelOwnerAgentTask()
    expect(okCancel.ok).toBe(true)
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    // @Remote service class also enforces requireOwner()
    const fakeService = Object.create(QqCompanionUiService.prototype) as QqCompanionUiService
    Object.defineProperty(fakeService, 'ctx', {
      value: { invocation: { peer: { principal: { kind: 'guest' } } } },
    })
    Object.defineProperty(fakeService, 'impl', { value: remote })
    await expect(fakeService.cancelOwnerAgentTask()).rejects.toThrow(/requires owner principal/)
  })

  it('routes end-to-end inbound WebSocket frames inside createAvenloQqRuntime without duplicating into lightweight turnPipeline', async () => {
    const db: SqlDatabaseLike = new DatabaseSync(':memory:')
    const socket = new FakeOneBotSocket()
    const llmCalls: string[] = []
    const root = createMockDesktopAgent({
      id: 'sess-e2e',
      title: '主桌面对话',
      onFollowup: (msg, handle) => {
        queueMicrotask(() => {
          handle.emitEvent({
            type: 'user/message',
            data: { id: msg.id, role: 'user', content: [{ type: 'text', text: '帮我执行测试' }] },
          })
          handle.emitEvent({
            type: 'assistant/message',
            data: { message: { role: 'assistant', content: [{ type: 'text', text: '桌面 Agent 已完成任务！' }] } },
          })
          handle.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        })
      },
    })

    const ctx: DshHostContextLike = {
      avenloCoreDb: db,
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-chat' }) },
      llm: {
        available: true,
        async generate(req) {
          llmCalls.push(JSON.stringify(req.content))
          return { text: '早安呀主人~' }
        },
      },
      get(key: string) {
        if (key === 'agents') {
          return {
            roots: () => [root.agent],
            get: (id: string) => (id === root.agent.id ? root.agent : undefined),
          }
        }
        return undefined
      },
    }

    const runtime = createAvenloQqRuntime(
      ctx,
      { onebotWsUrl: 'ws://127.0.0.1:3001', botQqId: '99999', ownerQqId: '10001' },
      {
        createSocket: async () => socket,
        agentSlowNoticeMs: 1_500,
        agentTaskTimeoutMs: 30_000,
      },
    )
    cleanups.push(() => runtime.dispose())
    await runtime.connectGateway()

    // Enable explicit mode via Remote saveSettings
    const ov = await runtime.remote.getOverview()
    expect(ov.ok).toBe(true)
    if (!ov.ok) return
    const save = await runtime.remote.saveSettings({
      expectedRevision: ov.value.revision,
      ownerAgentMode: 'explicit',
      bubbleHumanizeEnabled: false,
    })
    expect(save.ok).toBe(true)

    // 1. Owner sends /do task via OneBot WS -> handled by desktop agent, NOT chitchat LLM
    socket.pushInbound({
      post_type: 'message',
      message_type: 'private',
      self_id: 99999,
      user_id: 10001,
      message_id: 'e2e-1',
      sender: { user_id: 10001, nickname: '主人' },
      raw_message: '/do 帮我检查目录',
      message: [{ type: 'text', data: { text: '/do 帮我检查目录' } }],
    })
    await flushMicrotasks(12)
    await runtime.agentBridge.whenIdle()
    await flushMicrotasks(12)

    expect(root.followups).toHaveLength(1)
    expect(root.followups[0]?.content[0]?.text).toBe('帮我检查目录')
    expect(llmCalls).toHaveLength(0)
    expect(socket.privateTexts.some(m => m.text.includes('桌面 Agent 已完成任务'))).toBe(true)

    // 2. Owner sends ordinary greeting -> bypasses agentBridge and goes through lightweight turnPipeline LLM
    socket.pushInbound({
      post_type: 'message',
      message_type: 'private',
      self_id: 99999,
      user_id: 10001,
      message_id: 'e2e-2',
      sender: { user_id: 10001, nickname: '主人' },
      raw_message: '早安呀',
      message: [{ type: 'text', data: { text: '早安呀' } }],
    })
    await flushMicrotasks(16)
    expect(root.followups).toHaveLength(1)
    expect(llmCalls.length).toBeGreaterThanOrEqual(1)
  })

  it('isolates QQ steered/followup tasks from concurrent desktop turns so private desktop replies never leak and recursion lock never releases early', async () => {
    const root = createMockDesktopAgent({ id: 'sess-busy-iso', title: '桌面私密对话', initialStatus: 'running' })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // 1. Desktop turn is already running when QQ sends /do -> steered
    const qqMsg = makeOwnerDmMsg('/do 帮我查一下构建状态')
    const res = await h.bridge.tryHandleOwnerBatch([qqMsg], mkPrincipal(qqMsg))
    expect(res.handled).toBe(true)
    if (!res.handled) return
    expect(res.action).toBe('steered')
    expect(root.steers).toHaveLength(1)
    const ourUserMsgId = root.steers[0]!.id
    expect(root.guardActive()).toBe(true)
    expect(root.restrictReleaseCount()).toBe(0)

    // 2. In-flight desktop turn outputs private reply and finishes BEFORE our steered user/message is admitted
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'DESKTOP_PRIVATE_SECRET_REPLY' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await flushMicrotasks(8)

    // Private desktop reply MUST NOT leak to QQ, task stays running, and recursion lock MUST stay active
    expect(h.socket.privateTexts.some(m => m.text.includes('DESKTOP_PRIVATE_SECRET_REPLY'))).toBe(false)
    expect(h.bridge.getTaskStatus().status).toBe('running')
    expect(root.guardActive()).toBe(true)
    expect(root.restrictReleaseCount()).toBe(0)

    // 3. Harness now admits our steered user/message and completes our task
    root.emitEvent({
      type: 'user/message',
      data: { id: ourUserMsgId, role: 'user', content: [{ type: 'text', text: '帮我查一下构建状态' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'QQ_STEERED_BUILD_OK' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    const settled = await res.completion
    expect(settled?.status).toBe('completed')
    expect(root.guardActive()).toBe(false)
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)
    expect(h.socket.privateTexts.at(-1)?.text).toBe('QQ_STEERED_BUILD_OK')
    expect(h.socket.privateTexts.some(m => m.text.includes('DESKTOP_PRIVATE_SECRET_REPLY'))).toBe(false)

    // 4. Racing followup: foreign desktop user/message arrives before our followup user/message
    root.setStatus('idle')
    const qqMsg2 = makeOwnerDmMsg('/do 跑一次 lint')
    const res2 = await h.bridge.tryHandleOwnerBatch([qqMsg2], mkPrincipal(qqMsg2))
    expect(res2.handled).toBe(true)
    if (!res2.handled) return
    const ourFollowupId = root.followups[0]!.id

    root.emitEvent({
      type: 'user/message',
      data: { id: 'foreign-desktop-msg', role: 'user', content: [{ type: 'text', text: '桌面私密提问' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'FOREIGN_DESKTOP_REPLY' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
    await flushMicrotasks(8)
    expect(h.bridge.getTaskStatus().status).toBe('running')
    expect(h.socket.privateTexts.some(m => m.text.includes('FOREIGN_DESKTOP_REPLY'))).toBe(false)

    root.emitEvent({
      type: 'user/message',
      data: { id: ourFollowupId, role: 'user', content: [{ type: 'text', text: '跑一次 lint' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'QQ_FOLLOWUP_LINT_OK' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
    const settled2 = await res2.completion
    expect(settled2?.status).toBe('completed')
    expect(h.socket.privateTexts.at(-1)?.text).toBe('QQ_FOLLOWUP_LINT_OK')
    expect(h.socket.privateTexts.some(m => m.text.includes('FOREIGN_DESKTOP_REPLY'))).toBe(false)
  })

  it('tags dispatched followup/steer messages with avenlo-qq-owner source identity (no rpcId) and blocks all 5 GUI takeover tools until finally release', async () => {
    const expectedGuiTools = [
      'avenlo_observe_act',
      'avenlo_observe_gui_script',
      'avenlo_observe_ptc',
      'avenlo_observe_l1',
      'avenlo_observe_replay_skill',
    ] as const
    expect([...GUI_TAKEOVER_DENIED_TOOLS]).toEqual([...expectedGuiTools])

    const root = createMockDesktopAgent({ id: 'sess-prov-guard', title: '开发会话' })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // 1. Followup carries explicit source origin (`kind: 'user'`, `origin: 'avenlo-qq-owner'`, `qqMessageId`, NO `rpcId`)
    const msg1 = makeOwnerDmMsg('/do 跑单测', { messageId: 'qq-orig-101' })
    const res1 = await h.bridge.tryHandleOwnerBatch([msg1], mkPrincipal(msg1))
    expect(res1.handled).toBe(true)
    if (!res1.handled) return
    expect(res1.action).toBe('started')

    expect(root.followups).toHaveLength(1)
    const followupMsg = root.followups[0]!
    expect(followupMsg.source).toEqual({
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-orig-101',
    })
    expect('rpcId' in followupMsg.source).toBe(false)
    expect('form' in followupMsg.source).toBe(false)

    // 2. While active: ALL 5 GUI takeover tools and both QQ tools are denied; normal dev/read/search tools remain allowed
    expect(root.guardActive()).toBe(true)
    expect(root.guardOptions()).toEqual({ recheckAtDispatch: true })
    for (const toolName of expectedGuiTools) {
      expect(root.guardChecks(toolName)).toMatch(/GUI takeover/u)
    }
    expect(root.guardChecks(QQ_SEND_TOOL_NAME)).toBeDefined()
    expect(root.guardChecks(QQ_LIST_CONTACTS_TOOL_NAME)).toBeDefined()
    expect(root.guardChecks('bash')).toBeUndefined()
    expect(root.guardChecks('read_file')).toBeUndefined()
    expect(root.guardChecks('grep')).toBeUndefined()
    expect(root.guardChecks('avenlo_observe_screen')).toBeUndefined()
    expect(root.guardChecks('avenlo_observe_windows')).toBeUndefined()

    // 3. Steer while active also tags source identity with its own qqMessageId and no rpcId
    const steerMsg = makeOwnerDmMsg('/do 再跑一下 lint', { messageId: 'qq-orig-202' })
    const steerRes = await h.bridge.tryHandleOwnerBatch([steerMsg], mkPrincipal(steerMsg))
    expect(steerRes.handled).toBe(true)
    expect(root.steers).toHaveLength(1)
    expect(root.steers[0]!.source).toEqual({
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-orig-202',
    })
    expect('rpcId' in root.steers[0]!.source).toBe(false)

    // 4. After turn completes (finally release): guard is lifted and all 5 GUI takeover tools are allowed again
    root.emitEvent({
      type: 'user/message',
      data: { id: followupMsg.id, role: 'user', content: [{ type: 'text', text: '跑单测' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '单测与 lint 全绿。' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await res1.completion

    expect(root.guardActive()).toBe(false)
    for (const toolName of expectedGuiTools) {
      expect(root.guardChecks(toolName)).toBeUndefined()
    }
    expect(root.guardChecks(QQ_SEND_TOOL_NAME)).toBeUndefined()
    expect(root.guardChecks(QQ_LIST_CONTACTS_TOOL_NAME)).toBeUndefined()

    // 5. Empty messageId omits qqMessageId cleanly; cancel also releases GUI takeover guard
    const msgNoId = makeOwnerDmMsg('/do 检查分支状态', { messageId: '' })
    const res2 = await h.bridge.tryHandleOwnerBatch([msgNoId], mkPrincipal(msgNoId))
    expect(res2.handled).toBe(true)
    if (!res2.handled) return
    expect(root.followups[1]!.source).toEqual({
      kind: 'user',
      origin: 'avenlo-qq-owner',
    })
    expect('qqMessageId' in root.followups[1]!.source).toBe(false)
    expect('rpcId' in root.followups[1]!.source).toBe(false)
    for (const toolName of expectedGuiTools) {
      expect(root.guardChecks(toolName)).toMatch(/GUI takeover/u)
    }

    await h.bridge.cancelOwnerAgentTask()
    expect(root.guardActive()).toBe(false)
    for (const toolName of expectedGuiTools) {
      expect(root.guardChecks(toolName)).toBeUndefined()
    }
  })

  it('[P0] keeps recursion and GUI-takeover locks armed when a concurrent desktop turn ends with error or aborted while our QQ followup is still queued in agent.inbox', async () => {
    const root = createMockDesktopAgent({ id: 'sess-inbox-race', title: '并发桌面会话', withInbox: true })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // Case 1: Idle agent -> QQ queues followup -> desktop turn starts first and ends with `error`
    const qqMsg1 = makeOwnerDmMsg('/do 跑一下安全校验')
    const res1 = await h.bridge.tryHandleOwnerBatch([qqMsg1], mkPrincipal(qqMsg1))
    expect(res1.handled).toBe(true)
    if (!res1.handled) return
    const ourFollowup1 = root.followups[0]!
    expect(root.agent.inbox?.nextTurn?.map(m => m.id)).toEqual([ourFollowup1.id])

    // Concurrent desktop turn runs first and fails with `error` while our message is still in `agent.inbox.nextTurn`
    root.emitEvent({
      type: 'user/message',
      data: { id: 'desk-racing-1', role: 'user', content: [{ type: 'text', text: '桌面私密任务' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'DESKTOP_PRIVATE_ERROR_CONTEXT' }] } },
    })
    root.emitEvent({
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'error', error: { message: 'desktop upstream timeout' } } },
    })
    await flushMicrotasks(8)

    // Lock MUST stay armed across all 7 tools, task MUST stay running, and ZERO error/private text sent to QQ
    expect(h.bridge.getTaskStatus().status).toBe('running')
    expect(h.socket.privateTexts).toHaveLength(0)
    expect(root.guardActive()).toBe(true)
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictCalls).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)
    for (const toolName of QQ_BRIDGE_DENIED_TOOLS) {
      expect(root.guardChecks(toolName)).toBeDefined()
    }

    // Queued QQ turn now claims our message from inbox and runs with ALL 7 tools STILL blocked via tools.guard
    expect(root.claimInboxMessage(ourFollowup1.id)?.id).toBe(ourFollowup1.id)
    root.emitEvent({
      type: 'user/message',
      data: { id: ourFollowup1.id, role: 'user', content: [{ type: 'text', text: '跑一下安全校验' }] },
    })
    expect(root.guardActive()).toBe(true)
    for (const toolName of QQ_BRIDGE_DENIED_TOOLS) {
      expect(root.guardChecks(toolName)).toBeDefined()
    }
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'QQ_AUDIT_AFTER_ERROR_OK' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    const settled1 = await res1.completion
    expect(settled1?.status).toBe('completed')
    expect(h.socket.privateTexts.map(m => m.text)).toEqual(['QQ_AUDIT_AFTER_ERROR_OK'])
    expect(root.guardActive()).toBe(false)
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)

    // Case 2: Idle agent -> QQ queues followup -> desktop turn aborts BEFORE even emitting desktop user/message (`followup_pending`)
    root.setStatus('idle')
    const qqMsg2 = makeOwnerDmMsg('/do 重新构建产物')
    const res2 = await h.bridge.tryHandleOwnerBatch([qqMsg2], mkPrincipal(qqMsg2))
    expect(res2.handled).toBe(true)
    if (!res2.handled) return
    const ourFollowup2 = root.followups[1]!
    expect(root.agent.inbox?.nextTurn?.map(m => m.id)).toEqual([ourFollowup2.id])

    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'DESKTOP_PARTIAL_BEFORE_ABORT' }] } },
    })
    root.emitEvent({
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'aborted' } },
    })
    await flushMicrotasks(8)

    // Must STILL stay armed and blocked because `ourFollowup2` remains queued in `agent.inbox.nextTurn`
    expect(h.bridge.getTaskStatus().status).toBe('running')
    expect(root.guardActive()).toBe(true)
    expect(root.activeRestrictedTools()).toEqual([])
    for (const toolName of QQ_BRIDGE_DENIED_TOOLS) {
      expect(root.guardChecks(toolName)).toBeDefined()
    }

    // Queued QQ turn claims and completes cleanly with all 7 tools blocked throughout
    expect(root.claimInboxMessage(ourFollowup2.id)?.id).toBe(ourFollowup2.id)
    root.emitEvent({
      type: 'user/message',
      data: { id: ourFollowup2.id, role: 'user', content: [{ type: 'text', text: '重新构建产物' }] },
    })
    for (const toolName of QQ_BRIDGE_DENIED_TOOLS) {
      expect(root.guardChecks(toolName)).toBeDefined()
    }
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'QQ_BUILD_AFTER_ABORT_OK' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })

    const settled2 = await res2.completion
    expect(settled2?.status).toBe('completed')
    expect(h.socket.privateTexts.at(-1)?.text).toBe('QQ_BUILD_AFTER_ABORT_OK')
    expect(h.socket.privateTexts.some(m => m.text.includes('DESKTOP_PARTIAL_BEFORE_ABORT'))).toBe(false)
    expect(root.guardActive()).toBe(false)
    expect(root.activeRestrictedTools()).toEqual([])

    // Case 3: When our queued message IS explicitly discarded (`agent/inbox/discarded`), bridge settles and unlocks cleanly
    root.setStatus('running')
    const qqMsg3 = makeOwnerDmMsg('/do 等待外部取消')
    const res3 = await h.bridge.tryHandleOwnerBatch([qqMsg3], mkPrincipal(qqMsg3))
    expect(res3.handled).toBe(true)
    if (!res3.handled) return
    const ourSteer3 = root.steers[0]!
    expect(root.agent.inbox?.nextStep?.map(m => m.id)).toEqual([ourSteer3.id])
    expect(root.guardActive()).toBe(true)

    root.discardInboxMessage(ourSteer3.id)
    const settled3 = await res3.completion
    expect(settled3?.status).toBe('cancelled')
    expect(root.guardActive()).toBe(false)
    expect(root.activeRestrictedTools()).toEqual([])
  })

  it('[P1] restricts each global avenlo_observe_* tool individually even when scoped QQ tools throw in tools.restrict and disposes every acquired handle in finally', async () => {
    const root = createMockDesktopAgent({
      id: 'sess-per-tool-restrict',
      title: 'Scoped QQ + Global Observe',
      scopedUnknownTools: [QQ_SEND_TOOL_NAME, QQ_LIST_CONTACTS_TOOL_NAME],
    })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    const msg = makeOwnerDmMsg('/do 排查编译告警')
    const res = await h.bridge.tryHandleOwnerBatch([msg], mkPrincipal(msg))
    expect(res.handled).toBe(true)
    if (!res.handled) return

    // Zero tools.restrict mutations preserve the Desktop Root Agent's tool-schema KV cache
    expect(root.restrictCalls).toEqual([])
    expect(root.activeRestrictedTools()).toEqual([])
    // AND tools.guard is ALWAYS installed with recheckAtDispatch covering all 7 tools
    expect(root.guardActive()).toBe(true)
    expect(root.guardOptions()).toEqual({ recheckAtDispatch: true })
    for (const toolName of QQ_BRIDGE_DENIED_TOOLS) {
      expect(root.guardChecks(toolName)).toBeDefined()
    }

    root.emitEvent({
      type: 'user/message',
      data: { id: root.followups[0]!.id, role: 'user', content: [{ type: 'text', text: '排查编译告警' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '告警排查完成' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await res.completion

    // Guard disposer cleanly released in finally with zero restrict mutations
    expect(root.activeRestrictedTools()).toEqual([])
    expect(root.restrictReleaseCount()).toBe(0)
    expect(root.guardActive()).toBe(false)
  })

  it('[P2] does not send false confirmation or corrupt activeRun when agent.steer() throws', async () => {
    const root = createMockDesktopAgent({ id: 'sess-steer-throw', title: 'Steer 异常保护', withInbox: true })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // 1. Start active QQ task
    const initialMsg = makeOwnerDmMsg('/do 检查类型错误')
    const res1 = await h.bridge.tryHandleOwnerBatch([initialMsg], mkPrincipal(initialMsg))
    expect(res1.handled).toBe(true)
    if (!res1.handled) return
    const originalTaskId = res1.taskId
    const initialStatus = h.bridge.getTaskStatus()
    expect(initialStatus.status).toBe('running')
    expect(initialStatus.summary).toBe('检查类型错误')

    // 2. Make steer() throw -> send second QQ task while active
    root.setSteerError(new Error('inbox write rejected'))
    const steerMsg = makeOwnerDmMsg('/do 顺便把数据库也迁移了')
    const steerOutcome = await h.bridge.tryHandleOwnerBatch([steerMsg], mkPrincipal(steerMsg))
    expect(steerOutcome).toMatchObject({
      handled: true,
      action: 'steer_failed',
      taskId: originalTaskId,
    })

    // Must NOT send false confirmation, MUST notify cleanly, and MUST NOT corrupt activeRun summary/status
    expect(h.socket.privateTexts.some(m => m.text.includes('已把你的补充要求插进当前任务'))).toBe(false)
    expect(h.socket.privateTexts.at(-1)?.text).toContain('未能把补充要求插进当前任务')
    expect(h.socket.privateTexts.at(-1)?.text).not.toContain('inbox write rejected')
    expect(h.bridge.getTaskStatus()).toMatchObject({
      status: 'running',
      taskId: originalTaskId,
      summary: '检查类型错误',
    })

    // Original active task still completes normally and delivers its real reply
    const ourFollowup = root.followups[0]!
    root.claimInboxMessage(ourFollowup.id)
    root.emitEvent({
      type: 'user/message',
      data: { id: ourFollowup.id, role: 'user', content: [{ type: 'text', text: '检查类型错误' }] },
    })
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '类型检查 0 错误' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    const settled = await res1.completion
    expect(settled?.status).toBe('completed')
    expect(settled?.summary).toBe('检查类型错误')
    expect(h.socket.privateTexts.at(-1)?.text).toBe('类型检查 0 错误')

    // 3. Throwing steer() on a fresh busy desktop session returns `steer_failed`, releases lock, and sends no false confirmation
    root.setStatus('running')
    const countBefore = h.socket.privateTexts.length
    const freshSteer = makeOwnerDmMsg('/do 补跑单测')
    const freshOutcome = await h.bridge.tryHandleOwnerBatch([freshSteer], mkPrincipal(freshSteer))
    expect(freshOutcome).toMatchObject({ handled: true, action: 'steer_failed' })
    if (freshOutcome.handled && freshOutcome.completion) await freshOutcome.completion
    const newReplies = h.socket.privateTexts.slice(countBefore).map(m => m.text)
    expect(newReplies.some(t => t.includes('已把你的补充要求插进当前任务'))).toBe(false)
    expect(newReplies.some(t => t.includes('未能把任务交给电脑会话'))).toBe(true)
    expect(root.guardActive()).toBe(false)
    expect(root.activeRestrictedTools()).toEqual([])
  })

  it('guards against concurrent desktop turns when agent.inbox is unavailable and sanitizes raw errorMessage', async () => {
    const root = createMockDesktopAgent({ id: 'sess-no-inbox-race', title: '无 Inbox 并发', withInbox: false })
    const h = setupHarness({ mode: 'explicit', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    const msg = makeOwnerDmMsg('/do 运行回归测试')
    const res = await h.bridge.tryHandleOwnerBatch([msg], mkPrincipal(msg))
    expect(res.handled).toBe(true)
    if (!res.handled) return
    const ourFollowup = root.followups[0]!

    // Concurrent desktop turn emits assistant/message + aborted/error BEFORE our owned user/message
    root.emitEvent({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'DESKTOP_UNINBOXED_LEAK' }] } },
    })
    root.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
    root.emitEvent({
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'error', error: { message: 'desktop internal stack' } } },
    })
    await flushMicrotasks(8)
    expect(h.bridge.getTaskStatus().status).toBe('running')
    expect(root.guardActive()).toBe(true)
    expect(h.socket.privateTexts).toHaveLength(0)

    // Owned turn starts and fails with raw transport leak -> sanitized Chinese message sent to QQ DM
    root.emitEvent({
      type: 'user/message',
      data: { id: ourFollowup.id, role: 'user', content: [{ type: 'text', text: '运行回归测试' }] },
    })
    root.emitEvent({
      type: 'turn/end',
      data: {
        turn: 3,
        reason: {
          kind: 'error',
          error: { message: 'DeepSeek Messages transport failed: ECONNREFUSED https://api.internal:8443' },
        },
      },
    })
    const settled = await res.completion
    expect(settled?.status).toBe('failed')
    const sentText = h.socket.privateTexts.at(-1)?.text ?? ''
    expect(sentText).toContain('网络或模型服务暂时不可用')
    expect(sentText).not.toContain('DeepSeek Messages transport failed')
    expect(sentText).not.toContain('ECONNREFUSED')
    expect(sentText).not.toContain('api.internal')
    expect(root.guardActive()).toBe(false)
  })

  it('registers approval/user-questions wait notices with prepend: true so Cordis waterfall notifies QQ before desktop dialogs block', async () => {
    const onOptions: Array<{ readonly event: string; readonly prepend?: boolean | undefined }> = []
    const root = createMockDesktopAgent({ id: 'sess-prepend', title: '审批测试' })
    const origCtx = root.agent.ctx!
    const wrappedAgent: StructuralBridgeAgent = {
      ...root.agent,
      ctx: {
        ...origCtx,
        on(event, listener, options) {
          onOptions.push({ event, prepend: options?.prepend })
          return origCtx.on ? origCtx.on(event, listener, options) : () => {}
        },
      },
    }
    const h = setupHarness({ mode: 'explicit', agents: [wrappedAgent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    const msg = makeOwnerDmMsg('/do 检查构建')
    const res = await h.bridge.tryHandleOwnerBatch([msg], mkPrincipal(msg))
    expect(res.handled).toBe(true)
    expect(onOptions).toContainEqual({ event: 'approval/request', prepend: true })
    expect(onOptions).toContainEqual({ event: 'user-questions/request', prepend: true })

    if (res.handled) {
      await h.bridge.cancelOwnerAgentTask()
      await res.completion
    }
  })

  it('records [语音] transcript for voice-only owner bridge tasks and preserves clean task body', async () => {
    const root = createMockDesktopAgent({ id: 'sess-voice-task', title: '语音派活' })
    const h = setupHarness({ mode: 'auto', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const voiceMsg: InboundQqMessage = {
      messageId: 'voice-msg-1',
      surface: 'qq_dm',
      senderId: h.ownerQq,
      senderNickname: '若渡',
      text: '帮我检查一下项目报错',
      segments: [{ type: 'record', data: { file: 'voice.amr' } }],
      isMentionBot: false,
      isReplyToBot: false,
      receivedAtMs: 10_000,
    }
    const principal = resolveQqTurnPrincipal({ messages: [voiceMsg], verifiedOwnerQqId: h.ownerQq })
    const res = await h.bridge.tryHandleOwnerBatch([voiceMsg], principal)
    expect(res.handled).toBe(true)
    expect(root.followups[0]?.content[0]?.text).toBe('帮我检查一下项目报错')
    const hist = h.chat.listMessages({ scopeKey: 'owner_main', limit: 5 })
    expect(hist.ok && hist.value.some(m => m.direction === 'in' && m.text === '[语音] 帮我检查一下项目报错')).toBe(true)

    if (res.handled) {
      await h.bridge.cancelOwnerAgentTask()
      await res.completion
    }
  })

  it('routes owner /复习 Turn 1 and Turn 2 natural-language answer back to the same desktop session even when mode is off', async () => {
    const root = createMockDesktopAgent({
      id: 'sess-study-dm',
      title: '伴学会话',
      onFollowup(msg, handle) {
        handle.emitEvent({ type: 'user/message', data: { id: msg.id, role: 'user', content: msg.content } })
        handle.emitEvent({
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '先验概率和似然分别代表什么？' }] } },
        })
        handle.emitEvent({ type: 'turn/end', data: { turn: handle.followups.length, reason: { kind: 'stop' } } })
      },
    })
    let clock = 1_000_000
    const h = setupHarness({ mode: 'off', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000, nowMs: () => clock })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    // Turn 1: /复习 works even in mode: 'off'
    const turn1 = makeOwnerDmMsg('/复习 贝叶斯')
    const res1 = await h.bridge.tryHandleOwnerBatch([turn1], mkPrincipal(turn1))
    expect(res1.handled).toBe(true)
    expect(root.followups).toHaveLength(1)
    expect(root.followups[0]?.content[0]?.text).toContain('due_study_only: true')
    expect(root.followups[0]?.content[0]?.text).toContain('贝叶斯')
    if (res1.handled) await res1.completion

    // Turn 2: natural-language answer within 10 min routes back to the same session with FSRS review rubric
    clock += 60_000
    const turn2 = makeOwnerDmMsg('先验是看到证据前的belief，似然是假设下看到证据的概率')
    const res2 = await h.bridge.tryHandleOwnerBatch([turn2], mkPrincipal(turn2))
    expect(res2.handled).toBe(true)
    expect(root.followups).toHaveLength(2)
    expect(root.followups[1]?.content[0]?.text).toContain('avenlo_memory_study_review({ id, rating })')
    expect(root.followups[1]?.content[0]?.text).toContain('先验是看到证据前的belief')
    if (res2.handled) await res2.completion

    // Turn 3: after Turn 2 clears pendingStudyReview, normal DM falls back cleanly
    const turn3 = makeOwnerDmMsg('晚安呀')
    expect(await h.bridge.tryHandleOwnerBatch([turn3], mkPrincipal(turn3))).toEqual({ handled: false })
    expect(root.followups).toHaveLength(2)

    // Re-arm and confirm /cancel clears pendingStudyReview immediately
    const rearm = makeOwnerDmMsg('/复习')
    const resRearm = await h.bridge.tryHandleOwnerBatch([rearm], mkPrincipal(rearm))
    expect(resRearm.handled).toBe(true)
    if (resRearm.handled) await resRearm.completion
    const cancelMsg = makeOwnerDmMsg('/cancel')
    expect(await h.bridge.tryHandleOwnerBatch([cancelMsg], mkPrincipal(cancelMsg))).toMatchObject({ handled: true, action: 'no_active_task' })
    const afterCancel = makeOwnerDmMsg('这是普通闲聊')
    expect(await h.bridge.tryHandleOwnerBatch([afterCancel], mkPrincipal(afterCancel))).toEqual({ handled: false })

    // Re-arm and confirm TTL expiry clears pendingStudyReview
    const rearm2 = makeOwnerDmMsg('/复习')
    const resRearm2 = await h.bridge.tryHandleOwnerBatch([rearm2], mkPrincipal(rearm2))
    expect(resRearm2.handled).toBe(true)
    if (resRearm2.handled) await resRearm2.completion
    clock += 10 * 60_000 + 1
    const afterExpiry = makeOwnerDmMsg('超时后的消息')
    expect(await h.bridge.tryHandleOwnerBatch([afterExpiry], mkPrincipal(afterExpiry))).toEqual({ handled: false })
  })

  it('clears pendingStudyReview on owner rebound and keeps non-owner DMs blocked even in mode off', async () => {
    const root = createMockDesktopAgent({
      id: 'sess-study-rebind',
      title: '伴学会话',
      onFollowup(msg, handle) {
        handle.emitEvent({ type: 'user/message', data: { id: msg.id, role: 'user', content: msg.content } })
        handle.emitEvent({
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '请复述。' }] } },
        })
        handle.emitEvent({ type: 'turn/end', data: { turn: handle.followups.length, reason: { kind: 'stop' } } })
      },
    })
    const h = setupHarness({ mode: 'off', agents: [root.agent], slowNoticeMs: 10_000, taskTimeoutMs: 30_000 })
    const mkPrincipal = (m: InboundQqMessage) => resolveQqTurnPrincipal({ messages: [m], verifiedOwnerQqId: h.ownerQq })

    const t1 = makeOwnerDmMsg('/复习')
    const r1 = await h.bridge.tryHandleOwnerBatch([t1], mkPrincipal(t1))
    expect(r1.handled).toBe(true)
    if (r1.handled) await r1.completion

    const stranger = makeOwnerDmMsg('冒充作答', { senderId: asQqUserId('999888'), senderNickname: '陌生人' })
    expect(await h.bridge.tryHandleOwnerBatch([stranger], mkPrincipal(stranger))).toEqual({ handled: false })
    expect(root.followups).toHaveLength(1)

    h.bridge.handleOwnerRebound()
    const t2 = makeOwnerDmMsg('绑定重置后的消息')
    expect(await h.bridge.tryHandleOwnerBatch([t2], mkPrincipal(t2))).toEqual({ handled: false })
    expect(root.followups).toHaveLength(1)
  })
})
