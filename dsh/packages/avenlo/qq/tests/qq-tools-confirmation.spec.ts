import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  attachQqDesktopTools,
  buildQqStaticSystemPrompt,
  createAvenloQqRuntime,
  createQqDesktopToolDefinitions,
  FORBIDDEN_SOCIAL_TOOLS,
  resolveQqTurnPrincipal,
  SUPPLIED_QQ_CAPABILITIES,
  type QqDesktopToolDefinition,
  type SqlDatabaseLike,
  type StructuralDesktopAgent,
  type WebSocketLike,
} from '../src/runtime.ts'

interface ActionMockHandler {
  (action: string, params: Record<string, unknown>): unknown
}

function createActionSocketHarness(onAction?: ActionMockHandler): {
  socket: WebSocketLike
  sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }>
} {
  const sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }> = []
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket: WebSocketLike = {
    readyState: 1,
    send(data: string) {
      const parsed = JSON.parse(data) as { action: string; params: Record<string, unknown>; echo?: string }
      sent.push(parsed)
      if (typeof parsed.echo === 'string') {
        const replyData = onAction ? onAction(parsed.action, parsed.params) : { message_id: 500 + sent.length }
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
  return { socket, sent }
}

interface CapturedAskRequest {
  readonly questions: ReadonlyArray<{
    readonly id: string
    readonly header: string
    readonly multiSelect: boolean
    readonly question: string
    readonly detail: string
    readonly options: ReadonlyArray<{ readonly label: string }>
  }>
  readonly agent?: unknown
  readonly signal?: AbortSignal | undefined
}

function createRootAgent(userQuestions?: {
  ask(req: CapturedAskRequest): Promise<unknown>
}): StructuralDesktopAgent {
  return {
    id: 'root-agent-1',
    session: { id: 'sess-root', header: { origin: 'user' } },
    ctx: {
      get(key: string) {
        if (key === 'userQuestions') return userQuestions
        return undefined
      },
    },
  }
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xDC00 || next > 0xDFFF) return true
      i++
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

describe('avenlo_qq_send confirmation gate, inspectSendTarget, and parameter bounds', () => {
  it('omits hard 15s timeoutMs on sendTool, enforces list_contacts limit bounds, and inspects send targets cleanly', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    const groupId = asQqGroupId('90001')
    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') return [{ user_id: 20002, nickname: '小绿', remark: '室友小绿' }]
      if (action === 'get_group_list') return [{ group_id: 90001, group_name: '周末约饭群' }]
      return { message_id: 101 }
    })

    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => 1_000_000,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()
    await rt.chat.syncContacts()

    expect(rt.chat.inspectSendTarget('private', ownerId)).toEqual({
      scopeKey: 'owner_main',
      trustStatus: 'allowlisted',
      displayName: '主人',
    })
    expect(rt.chat.inspectSendTarget('private', friendId)).toEqual({
      scopeKey: `social_dm:qq:${friendId}`,
      trustStatus: 'known',
      displayName: '室友小绿',
    })
    expect(rt.chat.inspectSendTarget('group', groupId)).toEqual({
      scopeKey: `social_group:qq:${groupId}`,
      trustStatus: 'known',
      displayName: '周末约饭群',
    })
    expect(rt.chat.inspectSendTarget('group', '888888')).toEqual({
      scopeKey: 'social_group:qq:888888',
      trustStatus: 'known',
      displayName: '888888',
    })

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })

    expect(sendTool.timeoutMs).toBeUndefined()
    expect(sendTool.description).toContain('白名单')
    expect(sendTool.description).toContain('确认卡')

    const rootAgent = createRootAgent()
    await expect(listTool.execute({ limit: 0 }, { agent: rootAgent })).rejects.toThrow('1 and 100')
    await expect(listTool.execute({ limit: 101 }, { agent: rootAgent })).rejects.toThrow('1 and 100')
    await expect(listTool.execute({ limit: 1.5 }, { agent: rootAgent })).rejects.toThrow('1 and 100')
    const validList = JSON.parse((await listTool.execute({ limit: 1 }, { agent: rootAgent })).result) as {
      ok: boolean
      conversations: unknown[]
    }
    expect(validList.ok).toBe(true)
    expect(validList.conversations.length).toBe(1)

    await rt.dispose()
  })

  it('allows owner_main and allowlisted friends/groups directly without invoking userQuestions', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const friendId = asQqUserId('20002')
    const groupId = asQqGroupId('90001')
    let clockMs = 2_000_000
    const harness = createActionSocketHarness()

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
    expect((await rt.remote.setContactTrust({ scopeKey: `social_dm:qq:${friendId}`, trustStatus: 'allowlisted' })).ok).toBe(true)
    expect((await rt.remote.setContactTrust({ scopeKey: `social_group:qq:${groupId}`, trustStatus: 'allowlisted' })).ok).toBe(true)

    let askCalls = 0
    const rootWithQuestions = createRootAgent({
      async ask() {
        askCalls++
        return { answers: [] }
      },
    })
    const rootWithoutQuestions = createRootAgent()

    const [, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })

    const ownerRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: ownerId, text: '发给主人本人' },
      { agent: rootWithoutQuestions },
    )).result) as { ok: boolean; value?: { scopeKey: string } }
    expect(ownerRes.ok).toBe(true)
    expect(ownerRes.value?.scopeKey).toBe('owner_main')

    clockMs += 5_000
    const friendRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: friendId, text: '发给白名单好友' },
      { agent: rootWithQuestions },
    )).result) as { ok: boolean; value?: { scopeKey: string } }
    expect(friendRes.ok).toBe(true)
    expect(friendRes.value?.scopeKey).toBe(`social_dm:qq:${friendId}`)

    clockMs += 5_000
    const groupRes = JSON.parse((await sendTool.execute(
      { target_type: 'group', target_id: groupId, text: '发给白名单群' },
      { agent: rootWithoutQuestions },
    )).result) as { ok: boolean; value?: { scopeKey: string } }
    expect(groupRes.ok).toBe(true)
    expect(groupRes.value?.scopeKey).toBe(`social_group:qq:${groupId}`)

    expect(askCalls).toBe(0)
    expect(harness.sent.filter(f => f.action === 'send_private_msg' || f.action === 'send_group_msg')).toHaveLength(3)

    await rt.dispose()
  })

  it('short-circuits blocked targets, panic silent, disconnected gateway, and invalid payloads before invoking userQuestions', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const blockedFriend = asQqUserId('20099')
    const blockedGroup = asQqGroupId('90099')
    const strangerId = asQqUserId('30003')
    let gatewayConnected = true
    const harness = createActionSocketHarness()

    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => 3_000_000,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()
    expect((await rt.remote.setContactTrust({ scopeKey: `social_dm:qq:${blockedFriend}`, trustStatus: 'blocked' })).ok).toBe(true)
    expect((await rt.remote.setContactTrust({ scopeKey: `social_group:qq:${blockedGroup}`, trustStatus: 'blocked' })).ok).toBe(true)

    let askCalls = 0
    const rootAgent = createRootAgent({
      async ask() {
        askCalls++
        return { answers: [] }
      },
    })

    const [, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => (gatewayConnected ? rt.getGatewayStatus() : 'disconnected'),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })

    const badIdRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: 'bad id!', text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(badIdRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })

    const shortIdRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: '123', text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(shortIdRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })

    const tooLongRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: strangerId, text: 'x'.repeat(2_001) },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(tooLongRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })

    const blockedFriendRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: blockedFriend, text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(blockedFriendRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })

    const blockedGroupRes = JSON.parse((await sendTool.execute(
      { target_type: 'group', target_id: blockedGroup, text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(blockedGroupRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })

    gatewayConnected = false
    const disconnectedRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: strangerId, text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(disconnectedRes).toMatchObject({ ok: false, code: 'UNAVAILABLE' })

    gatewayConnected = true
    await rt.remote.triggerPanicSilent()
    const silentRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: strangerId, text: 'hello' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string }
    expect(silentRes).toMatchObject({ ok: false, code: 'UNAVAILABLE' })

    expect(askCalls).toBe(0)
    expect(harness.sent.filter(f => f.action === 'send_private_msg' || f.action === 'send_group_msg')).toHaveLength(0)

    await rt.dispose()
  })

  it('requires human confirmation for strangers and non-allowlisted known contacts/groups, blocks without userQuestions, validates answers strictly, and supports hostCtx fallback', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const knownFriend = asQqUserId('20002')
    const strangerQq = asQqUserId('30003')
    const strangerGroup = asQqGroupId('88001')
    let clockMs = 4_000_000
    const harness = createActionSocketHarness((action) => {
      if (action === 'get_friend_list') return [{ user_id: 20002, nickname: '小绿', remark: '' }]
      if (action === 'get_group_list') return []
      return { message_id: 777 }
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
    await rt.chat.syncContacts()

    const [, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })

    // 1) No userQuestions: fail closed for stranger DM, stranger group, and known friend
    const bareRoot = createRootAgent()
    for (const payload of [
      { target_type: 'private', target_id: strangerQq, text: '秘密内容' },
      { target_type: 'group', target_id: strangerGroup, text: '秘密内容' },
      { target_type: 'private', target_id: knownFriend, text: '秘密内容' },
    ]) {
      const blocked = JSON.parse((await sendTool.execute(payload, { agent: bareRoot })).result) as {
        ok: boolean
        code?: string
        message?: string
      }
      expect(blocked.ok).toBe(false)
      expect(blocked.code).toBe('CONFIRMATION_REQUIRED')
      expect(blocked.message).toContain('白名单')
    }
    expect(harness.sent.filter(f => f.action === 'send_private_msg' || f.action === 'send_group_msg')).toHaveLength(0)

    // 2) Cancel choice, ASK_CANCELLED throw, forged id, free-text-only, skipped, multi-select -> ALL blocked
    const rejectModes: Array<(req: CapturedAskRequest) => Promise<unknown>> = [
      async req => ({ answers: [{ id: req.questions[0]?.id, selected: ['取消'] }] }),
      async () => {
        const err = new Error('user dismissed card') as Error & { code: string }
        err.code = 'ASK_CANCELLED'
        throw err
      },
      async () => ({ answers: [{ id: 'avenlo-qq-send:forged-id', selected: ['确认发送'] }] }),
      async req => ({ answers: [{ id: req.questions[0]?.id, selected: [], freeText: '确认发送' }] }),
      async () => ({ answers: [] }),
      async req => ({ answers: [{ id: req.questions[0]?.id, selected: ['确认发送', '取消'] }] }),
      async () => undefined,
    ]
    for (const mode of rejectModes) {
      const agent = createRootAgent({ ask: mode })
      const res = JSON.parse((await sendTool.execute(
        { target_type: 'private', target_id: strangerQq, text: '测试取消' },
        { agent },
      )).result) as { ok: boolean; code?: string }
      expect(res.ok).toBe(false)
      expect(res.code).toBe('CANCELLED')
    }
    expect(harness.sent.filter(f => f.action === 'send_private_msg' || f.action === 'send_group_msg')).toHaveLength(0)

    // 3) Valid confirmation with exact id + '确认发送' sends and checks UTF-16 surrogate-safe preview & forwarded agent/signal
    const capturedRequests: CapturedAskRequest[] = []
    const controller = new AbortController()
    const approvingAgent = createRootAgent({
      async ask(req) {
        capturedRequests.push(req)
        return { answers: [{ id: req.questions[0]?.id, selected: ['确认发送'] }] }
      },
    })
    // Place emoji surrogate pair right across the 300-code-unit boundary (299 ASCII + 2-unit emoji + suffix)
    const boundaryText = `${'a'.repeat(299)}😀尾部内容`
    const confirmedRes = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: knownFriend, text: boundaryText },
      { agent: approvingAgent, signal: controller.signal },
    )).result) as { ok: boolean; value?: { sent: boolean; scopeKey: string } }

    expect(confirmedRes.ok).toBe(true)
    expect(confirmedRes.value?.sent).toBe(true)
    expect(confirmedRes.value?.scopeKey).toBe(`social_dm:qq:${knownFriend}`)
    expect(capturedRequests).toHaveLength(1)
    const req = capturedRequests[0]!
    expect(req.agent).toBe(approvingAgent)
    expect(req.signal).toBe(controller.signal)
    expect(req.questions).toHaveLength(1)
    const q = req.questions[0]!
    expect(q.id.startsWith('avenlo-qq-send:')).toBe(true)
    expect(q.header).toBe('确认发送 QQ 消息')
    expect(q.multiSelect).toBe(false)
    expect(q.options).toEqual([{ label: '确认发送' }, { label: '取消' }])
    expect(q.detail).toContain('QQ 好友')
    expect(q.detail).toContain(`小绿（${knownFriend}）`)
    expect(q.detail).toContain('不在 QQ 白名单中')
    expect(q.detail).toContain(`${'a'.repeat(299)}…`)
    expect(hasLoneSurrogate(q.detail)).toBe(false)

    // 4) Target blocked mid-confirmation is rechecked and rejected after user clicks confirm
    clockMs += 5_000
    const blockingMidwayAgent = createRootAgent({
      async ask(askReq) {
        await rt.remote.setContactTrust({ scopeKey: `social_group:qq:${strangerGroup}`, trustStatus: 'blocked' })
        return { answers: [{ id: askReq.questions[0]?.id, selected: ['确认发送'] }] }
      },
    })
    const midBlockedRes = JSON.parse((await sendTool.execute(
      { target_type: 'group', target_id: strangerGroup, text: '群里发一条' },
      { agent: blockingMidwayAgent },
    )).result) as { ok: boolean; code?: string }
    expect(midBlockedRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(harness.sent.filter(f => f.action === 'send_group_msg')).toHaveLength(0)

    // 5) hostCtx.get('userQuestions') fallback works via attachQqDesktopTools when agent.ctx lacks userQuestions
    clockMs += 5_000
    const registered: QqDesktopToolDefinition[] = []
    let hostAskCount = 0
    const hostFallbackAgent: StructuralDesktopAgent = {
      id: 'root-host-fallback',
      session: { id: 'sess-host', header: { origin: 'user', agentPreset: 'chat' } },
      ctx: {
        get(key: string) {
          if (key === 'tools') {
            return {
              register(def: QqDesktopToolDefinition) {
                registered.push(def)
                return () => {}
              },
            }
          }
          return undefined
        },
      },
    }
    const disposeAttached = attachQqDesktopTools({
      get(key: string) {
        if (key === 'userQuestions') {
          return {
            async ask(askReq: CapturedAskRequest) {
              hostAskCount++
              return { answers: [{ id: askReq.questions[0]?.id, selected: ['确认发送'] }] }
            },
          }
        }
        return undefined
      },
      inject(_deps, cb) {
        cb({
          get(key: string) {
            if (key === 'agents') {
              return {
                list: () => [hostFallbackAgent],
                roots: () => [hostFallbackAgent],
                get: (id: string) => (id === hostFallbackAgent.id ? hostFallbackAgent : undefined),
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

    const attachedSendTool = registered.find(t => t.name === 'avenlo_qq_send')
    expect(attachedSendTool).toBeDefined()
    const hostConfirmed = JSON.parse((await attachedSendTool!.execute(
      { target_type: 'private', target_id: strangerQq, text: '通过 hostCtx 确认发送' },
      { agent: hostFallbackAgent },
    )).result) as { ok: boolean; value?: { sent: boolean } }
    expect(hostConfirmed.ok).toBe(true)
    expect(hostConfirmed.value?.sent).toBe(true)
    expect(hostAskCount).toBe(1)

    disposeAttached()
    await rt.dispose()
  })

  it('rejects non-object arguments and invalid params with ToolArgsError (invalid arguments: prefix) instead of silently succeeding', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const harness = createActionSocketHarness()
    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => 5_000_000,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })
    const rootAgent = createRootAgent()

    const expectToolArgsError = async (promise: Promise<unknown>): Promise<void> => {
      let caught: unknown
      try {
        await promise
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      const err = caught as Error
      expect(err.name).toBe('ToolArgsError')
      expect(err.message.startsWith('invalid arguments:')).toBe(true)
    }

    // avenlo_qq_list_contacts accepts undefined (all properties optional)
    const emptyOk = JSON.parse((await listTool.execute(undefined, { agent: rootAgent })).result) as { ok: boolean }
    expect(emptyOk.ok).toBe(true)

    // Non-object payloads and bad keys/types are rejected with ToolArgsError
    for (const badArgs of ['{"limit":1}', ['a'], null, 42, true, { extraKey: 1 }, { limit: 0 }, { query: 123 }, { type: 'bad' }, { sync: 'yes' }]) {
      await expectToolArgsError(listTool.execute(badArgs, { agent: rootAgent }))
    }

    for (const badSendArgs of [
      undefined,
      '{"target_type":"private"}',
      ['private', ownerId, 'hi'],
      null,
      99,
      { target_type: 'private', target_id: ownerId, text: 'hi', unexpected: true },
      { target_type: 'channel', target_id: ownerId, text: 'hi' },
      { target_type: 'private', target_id: '   ', text: 'hi' },
      { target_type: 'private', target_id: ownerId, text: '' },
    ]) {
      await expectToolArgsError(sendTool.execute(badSendArgs, { agent: rootAgent }))
    }

    expect(harness.sent).toHaveLength(0)
    await rt.dispose()
  })

  it('propagates exec.signal abort into OneBot RPCs so syncContacts and sendManualMessage abort immediately without persisting or sending', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const strangerId = asQqUserId('30009')

    // Deferred OneBot socket: stores outbound frames and lets test resolve replies later
    const sent: Array<{ action: string; params: Record<string, unknown>; echo?: string }> = []
    const messageHandlers: Array<(data: string) => void> = []
    const deferredSocket: WebSocketLike = {
      readyState: 1,
      send(data: string) {
        sent.push(JSON.parse(data) as { action: string; params: Record<string, unknown>; echo?: string })
      },
      close() {
        // test double close
      },
      on(event, listener) {
        if (event === 'message') {
          messageHandlers.push(listener as (data: string) => void)
        }
      },
    }
    const emitReply = (echo: string, data: unknown): void => {
      const payload = JSON.stringify({ status: 'ok', retcode: 0, data, echo })
      for (const fn of messageHandlers) fn(payload)
    }

    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => 6_000_000,
      sleep: async () => {},
      createSocket: async () => deferredSocket,
    })
    await rt.connectGateway()

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })
    const rootAgent = createRootAgent()

    // 1) Mid-flight abort during syncContacts cancels OneBot wait immediately and never writes qq_contacts_cache
    const syncAbort = new AbortController()
    const syncPromise = listTool.execute({ sync: true }, { agent: rootAgent, signal: syncAbort.signal })
    expect(sent.map(f => f.action)).toEqual(['get_friend_list', 'get_group_list'])
    syncAbort.abort(new Error('sync_cancelled_by_user'))
    await expect(syncPromise).rejects.toThrow('sync_cancelled_by_user')

    // Even if delayed replies arrive afterward, they are ignored and cache remains empty
    emitReply(sent[0]!.echo!, [{ user_id: 20002, nickname: '迟到好友', remark: '' }])
    emitReply(sent[1]!.echo!, [{ group_id: 90001, group_name: '迟到群' }])
    const cachedAfterAbort = db.prepare('SELECT COUNT(1) AS cnt FROM qq_contacts_cache').get() as { cnt: number }
    expect(cachedAfterAbort.cnt).toBe(0)

    // 2) Mid-flight abort during sendManualMessage cancels OneBot send wait and does not record into qq_chat_messages
    const sendAbort = new AbortController()
    const sendPromise = sendTool.execute(
      { target_type: 'private', target_id: ownerId, text: '等待回包时取消' },
      { agent: rootAgent, signal: sendAbort.signal },
    )
    expect(sent.filter(f => f.action === 'send_private_msg')).toHaveLength(1)
    sendAbort.abort(new Error('send_cancelled_in_flight'))
    await expect(sendPromise).rejects.toThrow('send_cancelled_in_flight')
    const msgsAfterInFlightAbort = db.prepare('SELECT COUNT(1) AS cnt FROM qq_chat_messages').get() as { cnt: number }
    expect(msgsAfterInFlightAbort.cnt).toBe(0)

    // 3) Abort triggered before sendManualMessage (right as confirmation resolves) prevents any outbound frame
    const confirmAbort = new AbortController()
    const abortingAfterConfirmAgent = createRootAgent({
      async ask(askReq) {
        const res = { answers: [{ id: askReq.questions[0]?.id, selected: ['确认发送'] }] }
        confirmAbort.abort(new Error('aborted_after_confirm'))
        return res
      },
    })
    const framesBefore = sent.length
    await expect(sendTool.execute(
      { target_type: 'private', target_id: strangerId, text: '确认后立即中止不能外发' },
      { agent: abortingAfterConfirmAgent, signal: confirmAbort.signal },
    )).rejects.toThrow('aborted_after_confirm')
    expect(sent.length).toBe(framesBefore)

    await rt.dispose()
  })

  it('removes phantom video_digest capability from QQ system prompt and dead avenlo_pet_organize entry from FORBIDDEN_SOCIAL_TOOLS', () => {
    expect(SUPPLIED_QQ_CAPABILITIES).toEqual(['sticker_send', 'voice_say'])
    expect(SUPPLIED_QQ_CAPABILITIES as readonly string[]).not.toContain('video_digest')
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_pet_organize')).toBe(false)
    expect(FORBIDDEN_SOCIAL_TOOLS.has('avenlo_qq_send')).toBe(true)

    const ownerId = asQqUserId('10001')
    const principal = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm-cap-1',
        senderId: ownerId,
        senderNickname: '主人',
        surface: 'qq_dm',
        text: '你好',
        isMentionBot: false,
        isReplyToBot: false,
        receivedAtMs: 7_000_000,
        segments: [],
      }],
      verifiedOwnerQqId: ownerId,
    })
    const prompt = buildQqStaticSystemPrompt(principal, {
      suppliedCapabilities: SUPPLIED_QQ_CAPABILITIES,
    })
    expect(prompt).not.toContain('video_digest')
    expect(prompt).toContain('sticker_send')
    expect(prompt).toContain('voice_say')
  })

  it('normalizes camelCase aliases on avenlo_qq_send, rejects dual snake+camel keys, documents QQ_ID_RE & 2000-char cap, and emits localized actionable hints', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const harness = createActionSocketHarness()
    let clockMs = 8_000_000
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

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })
    const rootAgent = createRootAgent()

    // 1. Schema documents QQ_ID_RE format and 2000-char limit
    const sendProps = sendTool.parameters.properties as Record<string, { description?: string }>
    expect(sendProps.target_id?.description).toContain('5–19')
    expect(sendProps.target_id?.description).toContain('6–64')
    expect(sendProps.target_id?.description).toContain('OpenID')
    expect(sendProps.text?.description).toContain('2000')

    // 2. camelCase aliases (targetType, targetId) normalize cleanly and succeed
    const camelRes = JSON.parse((await sendTool.execute(
      { targetType: 'private', targetId: ownerId, text: '驼峰别名自动兼容' },
      { agent: rootAgent },
    )).result) as { ok: boolean; value?: { sent: boolean; scopeKey: string } }
    expect(camelRes.ok).toBe(true)
    expect(camelRes.value).toMatchObject({ sent: true, scopeKey: 'owner_main' })

    // 3. Dual camelCase + snake_case keys are rejected cleanly with ToolArgsError + Chinese hint
    clockMs += 5_000
    await expect(sendTool.execute(
      { target_type: 'private', targetType: 'private', target_id: ownerId, text: '冲突' },
      { agent: rootAgent },
    )).rejects.toThrow(/不能同时传入 target_type 与 targetType/u)
    await expect(sendTool.execute(
      { target_type: 'private', target_id: ownerId, targetId: ownerId, text: '冲突' },
      { agent: rootAgent },
    )).rejects.toThrow(/不能同时传入 target_id 与 targetId/u)

    // 4. Unsupported keys emit Chinese hint listing exact allowed keys
    await expect(listTool.execute({ foo: 1 }, { agent: rootAgent }))
      .rejects.toThrow(/不支持的参数：foo.*仅允许传入：query, type, sync, limit/u)
    await expect(sendTool.execute({ target_type: 'private', target_id: ownerId, text: 'hi', bar: 2 }, { agent: rootAgent }))
      .rejects.toThrow(/不支持的参数：bar.*仅允许传入：target_type, target_id, text/u)

    // 5. Validation fieldErrors provide actionable Chinese hints with format details
    const badId = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: '0123', text: '测试' },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string; fieldErrors?: Record<string, string> }
    expect(badId.ok).toBe(false)
    expect(badId.code).toBe('VALIDATION_ERROR')
    expect(badId.fieldErrors?.target_id).toContain('5–19')
    expect(badId.fieldErrors?.target_id).toContain('OpenID')

    const tooLong = JSON.parse((await sendTool.execute(
      { target_type: 'private', target_id: ownerId, text: 'a'.repeat(2_001) },
      { agent: rootAgent },
    )).result) as { ok: boolean; code?: string; fieldErrors?: Record<string, string> }
    expect(tooLong.ok).toBe(false)
    expect(tooLong.code).toBe('VALIDATION_ERROR')
    expect(tooLong.fieldErrors?.text).toContain('2000')

    await rt.dispose()
  })

  it('blocks __proto__, constructor, prototype injection payloads and prototype-only properties on QQ desktop tools', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const ownerId = asQqUserId('10001')
    const harness = createActionSocketHarness()
    const rt = createAvenloQqRuntime({ avenloCoreDb: db }, {
      onebotWsUrl: 'ws://127.0.0.1:3001',
      botQqId: '123456',
      ownerQqId: ownerId,
    }, {
      nowMs: () => 9_000_000,
      sleep: async () => {},
      createSocket: async () => harness.socket,
    })
    await rt.connectGateway()

    const [listTool, sendTool] = createQqDesktopToolDefinitions({
      chat: rt.chat,
      getGatewayStatus: () => rt.getGatewayStatus(),
      isSilent: () => rt.isSilent(),
      isDisposed: () => false,
    })
    const rootAgent = createRootAgent()

    const expectRejectedToolArgs = async (promise: Promise<unknown>, expectedFragment?: RegExp): Promise<void> => {
      let caught: unknown
      try {
        await promise
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      const err = caught as Error
      expect(err.name).toBe('ToolArgsError')
      expect(err.message.startsWith('invalid arguments:')).toBe(true)
      if (expectedFragment !== undefined) {
        expect(err.message).toMatch(expectedFragment)
      }
    }

    // 1. JSON.parse __proto__ setter bypass payloads are rejected before normalization
    const protoPayloadStranger: unknown = JSON.parse('{"__proto__":{"target_type":"private","target_id":"12345","text":"hi"}}')
    await expectRejectedToolArgs(sendTool.execute(protoPayloadStranger, { agent: rootAgent }), /__proto__/u)

    const protoPayloadOwner: unknown = JSON.parse(`{"__proto__":{"target_type":"private","target_id":"${ownerId}","text":"hi"}}`)
    await expectRejectedToolArgs(sendTool.execute(protoPayloadOwner, { agent: rootAgent }), /__proto__/u)

    // 2. constructor / prototype own keys are also rejected on sendTool and listTool
    const ctorPayload: unknown = JSON.parse(`{"constructor":{"prototype":{}},"target_type":"private","target_id":"${ownerId}","text":"hi"}`)
    await expectRejectedToolArgs(sendTool.execute(ctorPayload, { agent: rootAgent }), /constructor/u)

    const prototypeKeyPayload: unknown = JSON.parse(`{"prototype":{},"target_type":"private","target_id":"${ownerId}","text":"hi"}`)
    await expectRejectedToolArgs(sendTool.execute(prototypeKeyPayload, { agent: rootAgent }), /prototype/u)

    const listProtoPayload: unknown = JSON.parse('{"__proto__":{"limit":1}}')
    await expectRejectedToolArgs(listTool.execute(listProtoPayload, { agent: rootAgent }), /__proto__/u)

    // 3. Object inheriting target fields only via prototype chain cannot bypass validation
    const inheritedOnly: Record<string, unknown> = {}
    Object.setPrototypeOf(inheritedOnly, { target_type: 'private', target_id: ownerId, text: 'hi' })
    await expectRejectedToolArgs(sendTool.execute(inheritedOnly, { agent: rootAgent }))

    expect(harness.sent).toHaveLength(0)
    await rt.dispose()
  })
})
