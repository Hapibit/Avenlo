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
  CompanionSurfLedger,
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
} from '../src/index.ts'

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
  readonly restrictReleaseCount: () => number
  readonly guardActive: () => boolean
  readonly guardChecks: (toolName: string) => string | undefined
  readonly guardOptions: () => { readonly recheckAtDispatch?: boolean; readonly recheckBeforeOutput?: boolean } | undefined
  readonly subscriberCount: () => number
  setStatus(status: 'idle' | 'running'): void
  emitEvent(event: StructuralSessionEvent): void
}

function createMockDesktopAgent(opts: {
  readonly id: string
  readonly title?: string
  readonly cwd?: string
  readonly origin?: string
  readonly incognito?: boolean
  readonly lastActiveAtMs?: number
  readonly initialStatus?: 'idle' | 'running'
  readonly restrictThrowsScopedError?: boolean
  readonly onFollowup?: (msg: StructuralAgentUserMessage, handle: MockDesktopAgentHandle) => void
  readonly onSteer?: (msg: StructuralAgentUserMessage, handle: MockDesktopAgentHandle) => void
}): MockDesktopAgentHandle {
  let status: 'idle' | 'running' = opts.initialStatus ?? 'idle'
  let restrictReleases = 0
  let activeGuard: ((exec: { readonly name?: string }) => string | undefined) | null = null
  let lastGuardOptions: { readonly recheckAtDispatch?: boolean; readonly recheckBeforeOutput?: boolean } | undefined
  const listeners = new Set<(event: StructuralSessionEvent) => void>()
  const events: StructuralSessionEvent[] = []
  const followups: StructuralAgentUserMessage[] = []
  const steers: StructuralAgentUserMessage[] = []
  const cancels: Array<{ readonly kind: string; readonly reason?: string }> = []
  const restrictCalls: Array<{ readonly deny?: readonly string[]; readonly allow?: readonly string[] }> = []

  const agent: StructuralBridgeAgent = {
    id: opts.id,
    get status() {
      return status
    },
    session: {
      id: opts.id,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.lastActiveAtMs !== undefined ? { lastActiveAtMs: opts.lastActiveAtMs } : {}),
      header: {
        id: opts.id,
        createdAt: opts.lastActiveAtMs ?? 1_000,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.incognito ? { incognito: true } : {}),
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
      tools: {
        restrict(filter) {
          restrictCalls.push(filter)
          if (opts.restrictThrowsScopedError) {
            throw new Error('tools.restrict() names unknown global tool "avenlo_qq_send"')
          }
          let released = false
          return () => {
            if (!released) {
              released = true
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
      status = 'running'
      opts.onFollowup?.(message, handle)
    },
    steer(message) {
      steers.push(message)
      status = 'running'
      opts.onSteer?.(message, handle)
    },
    cancel(cause) {
      cancels.push(cause)
      status = 'idle'
    },
  }

  const handle: MockDesktopAgentHandle = {
    agent,
    followups,
    steers,
    cancels,
    restrictCalls,
    restrictReleaseCount: () => restrictReleases,
    guardActive: () => activeGuard !== null,
    guardChecks: (toolName: string) => activeGuard?.({ name: toolName }),
    guardOptions: () => lastGuardOptions,
    subscriberCount: () => listeners.size,
    setStatus(next) {
      status = next
    },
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

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    fn?.()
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
    readonly incognitoSessionIds?: readonly string[]
    readonly throwingLensSessionIds?: readonly string[]
    readonly slowNoticeMs?: number
    readonly taskTimeoutMs?: number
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
    const incognitoSet = new Set(opts.incognitoSessionIds ?? [])
    const throwingSet = new Set(opts.throwingLensSessionIds ?? [])
    const ctx: DshHostContextLike = {
      avenloCoreDb: db,
      get(key: string) {
        if (key === 'agents') return agentsRegistry
        if (key === 'avenloMemoryContext') {
          return {
            getSessionLens(sessionId: string) {
              if (throwingSet.has(sessionId)) throw new Error('lens db locked')
              return incognitoSet.has(sessionId) ? 'incognito' : 'full'
            },
          }
        }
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

    // 1. Mode 'off': even verified owner /do is not intercepted
    const ownerMsg = makeOwnerDmMsg('/do 跑一下单测')
    const ownerPrincipal = resolveQqTurnPrincipal({ messages: [ownerMsg], verifiedOwnerQqId: h.ownerQq })
    expect(ownerPrincipal.isVerifiedOwner).toBe(true)
    expect(await h.bridge.tryHandleOwnerBatch([ownerMsg], ownerPrincipal)).toEqual({ handled: false })
    expect(root.followups).toHaveLength(0)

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

  it('filters out subagent, avenlo-skydive-*, and incognito (including fail-closed lens error) sessions and handles empty desktop cleanly', async () => {
    const subagent = createMockDesktopAgent({ id: 'sess-sub', origin: 'subagent' })
    const skydive = createMockDesktopAgent({ id: 'avenlo-skydive-1234', title: 'Skydive' })
    const incognitoHeader = createMockDesktopAgent({ id: 'sess-incog-header', incognito: true })
    const incognitoLens = createMockDesktopAgent({ id: 'sess-incog-lens' })
    const brokenLens = createMockDesktopAgent({ id: 'sess-broken-lens' })
    const realOld = createMockDesktopAgent({ id: 'sess-old', title: '旧会话', lastActiveAtMs: 1_000 })
    const realNew = createMockDesktopAgent({ id: 'sess-new', cwd: 'D:\\project\\Avenlo', lastActiveAtMs: 9_000 })

    const h = setupHarness({
      mode: 'explicit',
      agents: [subagent.agent, skydive.agent, incognitoHeader.agent, incognitoLens.agent, brokenLens.agent, realOld.agent, realNew.agent],
      incognitoSessionIds: ['sess-incog-lens'],
      throwingLensSessionIds: ['sess-broken-lens'],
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
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'lint ok' }] } },
    })
    realOld.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    if (out2.handled) await out2.completion

    // No eligible desktop sessions -> honest friendly reply
    const hEmpty = setupHarness({ mode: 'explicit', agents: [subagent.agent, skydive.agent, incognitoLens.agent], incognitoSessionIds: ['sess-incog-lens'] })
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

    // Verify anti-recursion tools.restrict AND tools.guard were both invoked; guard denies QQ tools with recheckAtDispatch
    expect(root.restrictCalls).toEqual([{ deny: [QQ_SEND_TOOL_NAME, QQ_LIST_CONTACTS_TOOL_NAME] }])
    expect(root.guardActive()).toBe(true)
    expect(root.guardOptions()).toEqual({ recheckAtDispatch: true })
    expect(root.guardChecks(QQ_SEND_TOOL_NAME)).toContain('prevent recursion')
    expect(root.guardChecks(QQ_LIST_CONTACTS_TOOL_NAME)).toContain('prevent recursion')
    expect(root.guardChecks('bash')).toBeUndefined()

    // Before 1500ms: no slow notice yet
    await vi.advanceTimersByTimeAsync(1_400)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(0)

    // At 1500ms: slow notice fires ONCE (never twice even after more time passes)
    await vi.advanceTimersByTimeAsync(200)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.socket.privateTexts.filter(m => m.text.includes('开始处理'))).toHaveLength(1)

    // Emit intermediate tool-call step (MUST NOT be sent to QQ) + final pure assistant text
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
    expect(root.restrictReleaseCount()).toBe(1)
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
    expect(root.restrictReleaseCount()).toBe(2)

    // Idle cancel returns cancelled: false cleanly
    const idleCancel = await h.bridge.cancelOwnerAgentTask()
    expect(idleCancel.cancelled).toBe(false)
    expect(idleCancel.reason).toBe('idle')

    // 4. Start another task -> timeout cancels agent, sets status 'timeout', releases restrict, notifies QQ
    root.setStatus('idle')
    const m3 = makeOwnerDmMsg('/work 跑全量构建')
    const r3 = await h.bridge.tryHandleOwnerBatch([m3], mkPrincipal(m3))
    expect(r3.handled).toBe(true)
    await vi.advanceTimersByTimeAsync(5_100)
    if (r3.handled) await r3.completion
    expect(h.bridge.getTaskStatus().status).toBe('timeout')
    expect(root.cancels).toHaveLength(3)
    expect(root.restrictReleaseCount()).toBe(3)
    expect(h.socket.privateTexts.at(-1)?.text).toContain('自动中止')

    // 5. Start another task -> Panic Silent cancels immediately, releases restrict, sends ZERO outbound QQ message
    root.setStatus('idle')
    const countBeforePanic = h.socket.privateTexts.length
    const m4 = makeOwnerDmMsg('/执行 生成报告')
    const r4 = await h.bridge.tryHandleOwnerBatch([m4], mkPrincipal(m4))
    expect(r4.handled).toBe(true)
    h.setSilent(true)
    if (r4.handled) await r4.completion
    expect(h.bridge.getTaskStatus().status).toBe('cancelled')
    expect(root.cancels).toHaveLength(4)
    expect(root.restrictReleaseCount()).toBe(4)
    expect(h.socket.privateTexts.length).toBe(countBeforePanic)
  })

  it('persists ownerAgentMode & ownerAgentSessionId in QqConfigStore, enforces validation, and guards cancelOwnerAgentTask with checkOwner', async () => {
    const db: SqlDatabaseLike = new DatabaseSync(':memory:')
    const store = new QqConfigStore(db)
    const memory = new QqMemoryAdapter(db)
    const stickers = new QqStickerVault(db)
    const surf = new CompanionSurfLedger(db)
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
      surf,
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
      onFollowup: (_msg, handle) => {
        queueMicrotask(() => {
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
    cleanups.push(() => { runtime.dispose() })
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
    expect(root.restrictReleaseCount()).toBe(1)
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
})
