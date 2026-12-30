import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  clearVisionRouteCache,
  createAvenloQqRuntime,
  createCompanionPromiseRecorder,
  createQqTurnPipeline,
  extractAssistantQqPromise,
  extractOwnerQqPromise,
  looksLikeSecretText,
  QqMemoryAdapter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  type InboundQqMessage,
  type WebSocketLike,
} from '../src/runtime.ts'

function createFakeSocketHarness(): {
  readonly socket: WebSocketLike
  readonly sentActions: Array<{ readonly action: string; readonly params: Record<string, unknown> }>
  readonly emitFrame: (frame: Record<string, unknown>) => void
} {
  const msgListeners: Array<(data: Buffer | string) => void> = []
  const sentActions: Array<{ readonly action: string; readonly params: Record<string, unknown> }> = []
  const emitRaw = (raw: string): void => {
    for (const fn of msgListeners) fn(raw)
  }
  const socket: WebSocketLike = {
    readyState: 1,
    send(payload: string) {
      const parsed = JSON.parse(payload) as { action?: string; params?: Record<string, unknown>; echo?: string }
      if (parsed.action) sentActions.push({ action: parsed.action, params: parsed.params ?? {} })
      if (parsed.echo) {
        const echo = parsed.echo
        queueMicrotask(() => {
          emitRaw(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 'sent_w2' }, echo }))
        })
      }
    },
    close() {
      msgListeners.length = 0
    },
    on(event, listener) {
      const fn = listener as (...args: unknown[]) => void
      if (event === 'open') queueMicrotask(() => { fn() })
      else if (event === 'message') msgListeners.push(fn)
    },
  }
  return {
    socket,
    sentActions,
    emitFrame(frame) {
      emitRaw(JSON.stringify(frame))
    },
  }
}

afterEach(() => {
  clearVisionRouteCache()
  vi.restoreAllMocks()
})

describe('Wave 2: QQ owner explicit promise capture (qq-promise-capture & turn-pipeline & runtime)', () => {
  it('extracts explicit owner promises, rejects questions/negations/secrets/short fragments, and isolates social scopes', async () => {
    const validPromises = [
      '我答应你周末带你去吃火锅',
      '答应你周末带你去海边散步',
      '答应你的小蛋糕周末买给你',
      '我保证明天早睡绝对不熬夜',
      '说好了周五晚上一起看电影',
      '拉钩下周一起去爬梧桐山',
      '明天一定陪你去公园散步',
      '周末一定把实验报告写完',
      '大后天一定去帮你整理书架',
      '周六一定会陪你逛书店',
      '周日一定按时吃饭不熬夜',
      '下礼拜一定完成这个新功能',
      '以后一定早睡不熬夜啦',
      '一定会按时吃饭不让你担心',
      '我一定会早睡早起身体好',
      '我明天去医院复查',
      '今晚早睡绝不熬夜',
      '周末去公园散步',
      '我答应你今晚十一点前早睡，你今晚准备干嘛？',
      'I promise to finish the report tonight',
    ]
    for (const p of validPromises) {
      expect(extractOwnerQqPromise(p)).toBe(p)
    }

    const rejectedInputs = [
      '你答应我明天去吃饭吗',
      '明天一定陪你去公园？',
      '周末一定去爬山呢',
      '我答应你明天早睡，好不好？',
      '上周我一定去交材料',
      '上周一一定去交材料',
      '上周末去公园散步',
      'I promise to go?',
      '我不答应你周末去加班',
      '我没答应明天去开会',
      '别保证这种事情啦',
      'I do not promise anything today',
      'I won\'t promise to join tomorrow',
      '我答应你 sk-1234567890abcdefghijklmnop',
      '我答应你 password：superSecret99',
      '```ts\n// 我答应你周末带你去吃火锅\n```',
      '我答应你',
      '说好了',
      '今天午饭吃了牛肉面',
    ]
    for (const bad of rejectedInputs) {
      expect(extractOwnerQqPromise(bad)).toBeNull()
    }

    // End-to-end runtime wiring via avenloCompanion.recordVoiceCommitment
    const raw = new DatabaseSync(':memory:')
    const ownerId = asQqUserId('10001')
    const peerId = asQqUserId('20002')
    const groupId = asQqGroupId('80008')
    const harness = createFakeSocketHarness()

    const capturedCommitments: Array<Record<string, unknown>> = []
    let failCompanionNext = false
    const recordVoiceCommitment = vi.fn(async (input: Record<string, unknown>) => {
      if (failCompanionNext) throw new Error('companion write busy')
      capturedCommitments.push(input)
      return true
    })
    let nextLlmReply = '拉钩盖章！'
    let llmCalls = 0
    const services = new Map<string, unknown>([
      ['avenloCompanion', { recordVoiceCommitment }],
      ['agentDefaultModel', { currentSelection: () => ({ provider: 'bailian', model: 'qwen-plus' }) }],
      ['llm', {
        async *stream() {
          llmCalls += 1
          yield { type: 'text-delta', text: nextLlmReply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }],
    ])

    let clockMs = 9_000_000
    const runtime = createAvenloQqRuntime(
      { avenloCoreDb: raw, get: name => services.get(name) },
      { botQqId: '123456', ownerQqId: ownerId, onebotWsUrl: 'ws://127.0.0.1:3001' },
      {
        createSocket: async () => harness.socket,
        sleep: async () => undefined,
        groupQuietMs: 0,
        groupMaxWaitMs: 0,
        nowMs: () => clockMs,
      },
    )
    await runtime.connectGateway()

    const sendFrameAndWait = async (frame: Record<string, unknown>) => {
      clockMs += 5_000
      const before = llmCalls
      harness.emitFrame(frame)
      for (let i = 0; i < 40 && llmCalls === before; i += 1) {
        await new Promise(r => setTimeout(r, 10))
      }
      await new Promise(r => setTimeout(r, 20))
    }

    // 1. Owner DM explicit promise -> captured into avenloCompanion.recordVoiceCommitment
    await sendFrameAndWait({
      post_type: 'message',
      message_type: 'private',
      message_id: 'pr_own_1',
      user_id: Number(ownerId),
      sender: { nickname: 'Owner' },
      raw_message: '我答应你周末一起去吃潮汕牛肉火锅',
      message: [{ type: 'text', data: { text: '我答应你周末一起去吃潮汕牛肉火锅' } }],
    })
    expect(capturedCommitments).toHaveLength(1)
    expect(capturedCommitments[0]).toMatchObject({
      sessionId: 'avenlo-qq:owner_main',
      text: '我答应你周末一起去吃潮汕牛肉火锅',
      callId: 'qq:pr_own_1',
      source: 'qq_owner_dm',
    })
    expect(typeof capturedCommitments[0]?.dueAt).toBe('number')
    expect((capturedCommitments[0]?.dueAt as number) > 0).toBe(true)

    // 1b. Assistant explicit promise in owner DM reply -> captured with dueAt & assistant callId
    nextLlmReply = '好呀，我答应你明天早上八点准时提醒你背单词！'
    await sendFrameAndWait({
      post_type: 'message',
      message_type: 'private',
      message_id: 'pr_own_2',
      user_id: Number(ownerId),
      sender: { nickname: 'Owner' },
      raw_message: '明早记得喊我背单词哦',
      message: [{ type: 'text', data: { text: '明早记得喊我背单词哦' } }],
    })
    expect(capturedCommitments).toHaveLength(2)
    expect(capturedCommitments[1]).toMatchObject({
      sessionId: 'avenlo-qq:owner_main',
      text: '我答应你明天早上八点准时提醒你背单词',
      callId: 'qq:assistant:pr_own_2',
      source: 'qq_owner_dm',
    })
    expect(typeof capturedCommitments[1]?.dueAt).toBe('number')
    expect((capturedCommitments[1]?.dueAt as number) > 0).toBe(true)
    nextLlmReply = '拉钩盖章！'

    // 2. Social DM & Social Group promises (including assistant replies) NEVER invoke recordVoiceCommitment
    nextLlmReply = '我答应你明天提醒你带伞'
    await sendFrameAndWait({
      post_type: 'message',
      message_type: 'private',
      message_id: 'pr_soc_1',
      user_id: Number(peerId),
      sender: { nickname: 'Stranger' },
      raw_message: '我答应你周末一起去吃火锅',
      message: [{ type: 'text', data: { text: '我答应你周末一起去吃火锅' } }],
    })
    await sendFrameAndWait({
      post_type: 'message',
      message_type: 'group',
      group_id: Number(groupId),
      message_id: 'pr_grp_1',
      user_id: Number(ownerId),
      sender: { nickname: 'Owner' },
      raw_message: '[CQ:at,qq=123456] 我保证明天带零食来',
      message: [
        { type: 'at', data: { qq: '123456' } },
        { type: 'text', data: { text: ' 我保证明天带零食来' } },
      ],
    })
    expect(capturedCommitments).toHaveLength(2)

    // 3. Companion rejection logs warning and NEVER blocks QQ reply
    failCompanionNext = true
    const warnSpy: string[] = []
    const pipeDb = new DatabaseSync(':memory:')
    const pipeMem = new QqMemoryAdapter(pipeDb)
    pipeMem.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const pipe = createQqTurnPipeline({
      memory: pipeMem,
      stickers: new QqStickerVault(pipeDb),
      voiceQueue: {
        synthesizeReply: async () => ({
          ok: false, reason: 'empty-speakable', message: 'skip', textOnlyBlocks: [], stickerQueries: [],
        }),
      },
      recordOwnerPromise: async () => { throw new Error('companion busy') },
      getClient: () => null,
      getLlm: () => undefined,
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'bailian', model: 'qwen-plus' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => 2_000,
      log: { warn: (m) => { warnSpy.push(m) } },
    })
    const promiseMsg: InboundQqMessage = {
      messageId: 'pr_err_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: '说好了明天早起一起去跑步',
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: 2_000,
      segments: [{ type: 'text', data: { text: '说好了明天早起一起去跑步' } }],
    }
    const resErr = await pipe.processBatch([promiseMsg], resolveQqTurnPrincipal({ messages: [promiseMsg], verifiedOwnerQqId: ownerId }))
    await new Promise(r => setTimeout(r, 10))
    expect(resErr).toEqual({ action: 'skipped', reason: 'llm_unavailable' })
    expect(warnSpy.some(w => w.includes('owner promise capture failed'))).toBe(true)

    pipe.dispose()
    pipeDb.close()
    await runtime.dispose()
    raw.close()
  })

  it('enforces owner-promise-extract parity for secrets, retention refusals, non-action future statements, negations, code dumps, and removes recordVoicePromise fallback', () => {
    const secretSamples = [
      'github_pat_1234567890abcdef1234',
      'glpat-abcdefghijklmnop1234',
      'xoxb-1234567890-abcdef',
      'AIzaSyD1234567890abcdefghijk',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
      'token=abc123',
      'ｔｏｋｅｎ＝abc123',
      'password=1234',
      '密码：1234',
      '我的密码是abc',
      '密钥为secret_val',
      '口令=666',
      '-----BEGIN RSA PRIVATE KEY-----',
      'sk-12345678',
      'ghp_1234567890abcdef',
      'AKIA1234567890ABCDEF',
      'Bearer abcd12',
    ]
    for (const secret of secretSamples) {
      expect(looksLikeSecretText(secret), `expected secret match for: ${secret}`).toBe(true)
    }

    const rejectedParityInputs = [
      // Chinese password / JWT / AIza / GitHub / GitLab / Slack / bare token / short password
      '我答应你我的密码是1234',
      '我答应你密钥：abcd',
      '我答应你口令=8888',
      '我答应你 token=abc123 别弄丢',
      '我答应你 password=1234 记住',
      '我答应你 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
      '我答应你 AIzaSyD1234567890abcdefghijk',
      '我答应你 github_pat_1234567890abcdef1234',
      '我答应你 glpat-abcdefghijklmnop1234',
      '我答应你 xoxb-1234567890-abcdef',
      // Retention refusals
      '我答应你明天去跑步，别记这件事',
      '说好了周末去爬山，不要保存这条',
      '我保证明天早睡，不许记下来',
      'I promise to call you tomorrow, don\'t remember this',
      'I promise to finish it tonight, do not save',
      // Non-action statement after future-time 一定
      '明天一定下雨呀',
      '周末一定降温很多',
      '今晚一定很热闹吧',
      // Missing negations & third-party promises
      '我不会保证明天准时到',
      '我不会承诺周末一定去',
      '我没承诺过明天去开会',
      '我不发誓这种事情',
      '我不会发誓一定早起',
      '明天不一定陪你去公园',
      '不是说好明天去爬山的',
      'I will not promise to join tomorrow',
      '他答应你明天去吃火锅',
      // Stack trace, code syntax, HTML markup, and multiline code/kv dumps
      'Error: boom\n    at run (/app/index.ts:12:4)\n我答应你明天修好',
      'function promise() { return "我答应你周末去"; }',
      '<div>我答应你周末去吃火锅</div>',
      '我答应你周末去\nline2\nline3\nhost=127.0.0.1\nport=3000',
    ]
    for (const bad of rejectedParityInputs) {
      expect(extractOwnerQqPromise(bad), `expected rejection for: ${bad}`).toBeNull()
    }

    // Non-newline control characters are sanitized cleanly on legitimate promises
    expect(extractOwnerQqPromise('我答应你\u0007周末去吃火锅')).toBe('我答应你 周末去吃火锅')

    // createCompanionPromiseRecorder invokes ONLY public recordVoiceCommitment, NEVER recordVoicePromise
    const internalFallback = vi.fn(async () => true)
    const recorderNoPublic = createCompanionPromiseRecorder(
      () => ({ recordVoicePromise: internalFallback } as never),
    )
    recorderNoPublic({ text: '我答应你周末带你去吃火锅', nowMs: 1_000, messageId: 'm1' })
    expect(internalFallback).not.toHaveBeenCalled()

    const publicMethod = vi.fn(async () => true)
    const recorderPublic = createCompanionPromiseRecorder(() => ({ recordVoiceCommitment: publicMethod }))
    recorderPublic({ text: '我答应你周末带你去吃火锅', nowMs: 1_000, dueAt: 1_760_000_000_000, messageId: 'm2' })
    expect(publicMethod).toHaveBeenCalledTimes(1)
    expect(publicMethod).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'avenlo-qq:owner_main',
      text: '我答应你周末带你去吃火锅',
      at: 1_000,
      dueAt: 1_760_000_000_000,
      callId: 'qq:m2',
      source: 'qq_owner_dm',
    }))

    // extractAssistantQqPromise: accepts high-confidence assistant commitments and rejects noise
    expect(extractAssistantQqPromise('一言为定，明天提醒你吃早饭')).toBe('一言为定，明天提醒你吃早饭')
    expect(extractAssistantQqPromise('放心吧，回头帮你记住带钥匙。')).toBe('回头帮你记住带钥匙')
    expect(extractAssistantQqPromise('拉钩盖章！')).toBeNull()
    expect(extractAssistantQqPromise('我答应你明天提醒你，好不好？')).toBeNull()
    expect(extractAssistantQqPromise('我答应你记住 token=abc123456')).toBeNull()
  })

})
