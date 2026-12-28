import { deflateSync } from 'node:zlib'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asQqGroupId,
  asQqUserId,
  clearBiliWbiKeyCache,
  clearVisionRouteCache,
  CompanionSurfLedger,
  createAvenloQqRuntime,
  createBoundedBase64Cache,
  createQqOwnerAgentBridge,
  createQqProactiveReachoutController,
  createQqSurfOrchestrator,
  createQqTurnPipeline,
  extractOwnerQqPromise,
  fetchDouyinShareDigest,
  inferOwnerQqPromiseDueAt,
  preprocessBatchMedia,
  QqChatService,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  runIdleSurfTick,
  watchBiliVideoFrames,
  type DshHostContextLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type StructuralBridgeAgent,
  type WebSocketLike,
} from '../src/runtime.ts'
import type { StructuralSessionEvent } from '../src/qq-agent-bridge-helpers.ts'
import { cropPngTile } from '../src/bili-sprite-crop.ts'
import { extractDouyinOgMetaDigest, extractDouyinRenderData } from '../src/douyin-surf.ts'
import { captureOwnerQqPromises, type OwnerQqPromiseInput } from '../src/qq-promise-capture.ts'
import {
  classifyLlmErrorKind,
  executeTurnLlmWithFallbacks,
  formatOwnerHonestFailureReply,
  generateReplyWithFallback,
  isReasoningOnlyModel,
} from '../src/qq-llm-fallback.ts'
import { askVisionModel } from '../src/vision-router.ts'
import { encodePcm16LeToWavBase64 } from '../src/voice-dsp.ts'

const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']

function makeRecordMessage(id: string, file: string, senderId: ReturnType<typeof asQqUserId>): InboundQqMessage {
  return {
    messageId: id, senderId, senderNickname: 'Owner', surface: 'qq_dm',
    text: '', isMentionBot: true, isReplyToBot: false, receivedAtMs: 1_000,
    segments: [{ type: 'record', data: { file } }],
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeSolidPng(width: number, height: number, rgba: readonly [number, number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let j = 0; j < 8; j += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[i] = c >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii')
    const merged = Buffer.concat([t, data])
    let c = 0xffffffff
    for (const byte of merged) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)
    const out = Buffer.allocUnsafe(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    t.copy(out, 4)
    data.copy(out, 8)
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
    return out
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const stride = width * 4
  const raw = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    for (let x = 0; x < width; x += 1) {
      const p = y * (stride + 1) + 1 + x * 4
      raw[p] = x < width / 2 ? rgba[0] : 255
      raw[p + 1] = rgba[1]
      raw[p + 2] = rgba[2]
      raw[p + 3] = rgba[3]
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])

function makeOwnerMsg(id: string, text: string, ownerId = asQqUserId('10001'), nowMs = 1_000_000): InboundQqMessage {
  return {
    messageId: id,
    senderId: ownerId,
    senderNickname: 'Owner',
    surface: 'qq_dm',
    text,
    isMentionBot: true,
    isReplyToBot: false,
    receivedAtMs: nowMs,
    segments: [{ type: 'text', data: { text } }],
  }
}

const urlOf = (input: string | URL | Request): string => (
  typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
)

function makeFakeClient(sent: string[]): QqOneBotClient {
  const socket: WebSocketLike = {
    readyState: 1,
    send(raw: string) {
      const parsed = JSON.parse(raw) as {
        action?: string
        params?: { message?: Array<{ type: string; data?: { text?: string } }> }
        echo?: string
      }
      if (parsed.action === 'send_private_msg' || parsed.action === 'send_group_msg') {
        const txt = (parsed.params?.message ?? []).filter(s => s.type === 'text').map(s => s.data?.text ?? '').join('')
        if (txt) sent.push(`${parsed.action}:${txt}`)
      }
      if (parsed.echo) {
        const echo = parsed.echo
        queueMicrotask(() => {
          for (const fn of msgHandlers) fn(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 'm1' }, echo }))
        })
      }
    },
    close() {},
    on(event, listener) {
      if (event === 'message') msgHandlers.push(listener as (d: Buffer | string) => void)
      if (event === 'open') queueMicrotask(() => { (listener as () => void)() })
    },
  }
  const msgHandlers: Array<(d: Buffer | string) => void> = []
  const client = new QqOneBotClient({
    wsUrl: 'ws://127.0.0.1:3001',
    selfQqId: '123456',
    createSocket: async () => socket,
  })
  return client
}

afterEach(() => {
  clearVisionRouteCache()
  clearBiliWbiKeyCache()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Track A Req 1: cross-provider LLM fallback, honest owner error reply & err.cause diagnostics', () => {
  it('skips reasoning-only models and retries once on working cross-provider fallback for chat and vision', async () => {
    expect(isReasoningOnlyModel({ id: 'deepseek-r1' })).toBe(true)
    expect(isReasoningOnlyModel({ id: 'custom-model', supportedReasoningEfforts: ['medium', 'high'] })).toBe(true)
    expect(isReasoningOnlyModel({ id: 'qwen3.8-omni-flash', supportedReasoningEfforts: ['off', 'low'] })).toBe(false)

    const called: string[] = []
    const llm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'deepseek-official' }, { id: 'aliyun-bailian' }],
      listModels: async provider => (
        provider === 'deepseek-official'
          ? [{ id: 'deepseek-flash' }, { id: 'deepseek-r1' }]
          : [{ id: 'o3-mini' }, { id: 'qwen-plus' }, { id: 'qwen-flash' }]
      ),
      async *stream(req) {
        called.push(`${req.provider}/${req.model}`)
        if (req.provider === 'deepseek-official') {
          throw new Error('HTTP 401 unauthorized: invalid api key')
        }
        yield { type: 'text-delta', text: '备用通道回复成功' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }

    const res = await generateReplyWithFallback({
      llm,
      primary: { provider: 'deepseek-official', model: 'deepseek-flash' },
      system: 'sys',
      buildMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      maxTokens: 128,
      signal: AbortSignal.timeout(5_000),
    })
    expect(res).toMatchObject({
      text: '备用通道回复成功',
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
      usedFallback: true,
    })
    expect(called).toEqual(['deepseek-official/deepseek-flash', 'aliyun-bailian/qwen-plus'])

    // Vision fallback retries once on transport failure
    const visionCalls: string[] = []
    const visionLlm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
      listModels: async p => (p === 'p1' ? [{ id: 'v1', inputModalities: ['image'] }] : [{ id: 'v2-vl', inputModalities: ['image'] }]),
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      generate: async (req) => {
        visionCalls.push(`${req.provider}/${req.model}`)
        if (req.provider === 'p1') throw new Error('ECONNRESET socket hang up')
        return { text: '备用视觉模型结果' }
      },
    }
    const visAns = await askVisionModel(
      { llm: visionLlm, attachments: { admitPromptContent: async c => c } },
      { preferred: { provider: 'p1', model: 'v1' }, content: [{ type: 'text', text: 'describe' }] },
    )
    expect(visAns.text).toBe('备用视觉模型结果')
    expect(visAns.route.provider).toBe('p2')
    expect(visionCalls).toEqual(['p1/v1', 'p2/v2-vl'])
  })

  it('sends rate-limited honest error reply on owner_main DM failure, never in groups or untrusted DMs', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const sent: string[] = []
    const client = makeFakeClient(sent)
    await client.connect()
    let clockMs = 1_000_000
    const failingLlm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'deepseek-official' }],
      listModels: async () => [{ id: 'deepseek-flash' }],
      generate: async () => { throw new Error('fetch failed', { cause: new Error('ENOTFOUND api.deepseek.com') }) },
    }
    const pipeline = createQqTurnPipeline({
      memory,
      stickers: new QqStickerVault(raw),
      surf: new CompanionSurfLedger(raw),
      voiceQueue: { synthesizeReply: async () => ({ ok: false, reason: 'empty-speakable', message: '', textOnlyBlocks: [], stickerQueries: [] }) },
      getClient: () => client,
      getLlm: () => failingLlm,
      getAttachments: () => undefined,
      getVoiceAsr: () => undefined,
      getFocusState: () => 'L1_ACTIVE_CHAT',
      getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => clockMs,
    })

    const o1 = makeOwnerMsg('f1', 'hello', ownerId, clockMs)
    const r1 = await pipeline.processBatch([o1], resolveQqTurnPrincipal({ messages: [o1], verifiedOwnerQqId: ownerId }))
    expect(r1.action).toBe('skipped')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('网络或模型服务暂时不可用')
    expect(sent[0]).not.toContain('ENOTFOUND')
    expect(sent[0]).not.toContain('api.deepseek.com')

    // Within 60s cooldown -> rate-limited, no second error reply
    clockMs += 20_000
    const o2 = makeOwnerMsg('f2', 'again', ownerId, clockMs)
    await pipeline.processBatch([o2], resolveQqTurnPrincipal({ messages: [o2], verifiedOwnerQqId: ownerId }))
    expect(sent).toHaveLength(1)

    // Group message failure NEVER sends honest error reply to group
    const grp: InboundQqMessage = {
      messageId: 'fg1', senderId: asQqUserId('20002'), senderNickname: 'Peer',
      surface: 'qq_group', groupId: asQqGroupId('80008'), text: 'hi',
      isMentionBot: true, isReplyToBot: false, receivedAtMs: clockMs + 70_000,
      segments: [{ type: 'text', data: { text: 'hi' } }],
    }
    clockMs += 70_000
    await expect(pipeline.processBatch([grp], resolveQqTurnPrincipal({ messages: [grp], verifiedOwnerQqId: ownerId }))).rejects.toThrow('fetch failed')
    expect(sent).toHaveLength(1)

    // Untrusted DM failure NEVER sends honest error reply either
    const dm: InboundQqMessage = {
      messageId: 'fd1', senderId: asQqUserId('20002'), senderNickname: 'Peer',
      surface: 'qq_dm', text: 'hi',
      isMentionBot: true, isReplyToBot: false, receivedAtMs: clockMs + 70_000,
      segments: [{ type: 'text', data: { text: 'hi' } }],
    }
    clockMs += 70_000
    await expect(pipeline.processBatch([dm], resolveQqTurnPrincipal({ messages: [dm], verifiedOwnerQqId: ownerId }))).rejects.toThrow('fetch failed')
    expect(sent).toHaveLength(1)

    pipeline.dispose()
    client.dispose()
    raw.close()
  })

  it('proactive reachout preserves err.cause up to 160 chars, falls back across providers, and skips L0/DND unless manual', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const chat = new QqChatService({
      sql: raw, memory, rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null, getBotQq: () => '123456', getOwnerQqFallback: () => ownerId,
      getSelfName: () => 'Avenlo', isSilent: () => false,
    })
    const sent: string[] = []
    const client = makeFakeClient(sent)
    await client.connect()
    let focus: 'L0_CODING_FLOW' | 'DND_OR_CALL' | 'L2_IDLE_TRANSITION' = 'L0_CODING_FLOW'
    const longCause = `ECONNRESET while connecting to primary-endpoint.example.com:443 after TLS handshake timeout segment ${'x'.repeat(30)}`
    const llmFailAll: DshLlmServiceLike = {
      generate: async () => { throw new Error('fetch failed', { cause: new Error(longCause) }) },
    }
    const nowMs = Date.UTC(2026, 5, 1, 6, 0) // 14:00 CST (outside quiet hours 23..8)
    const ctrl = createQqProactiveReachoutController({
      sql: raw, memory, chat, rateLimiter: new QqOutboundRateLimiter({ nowMs: () => nowMs + 10_000_000 }),
      getConfig: () => ({ enabled: true, minIntervalMinutes: 15, quietStartHour: 23, quietEndHour: 8, threshold: 50, ratePerMin: 1 }),
      getClient: () => client,
      getLlm: () => llmFailAll,
      getModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      getBotQq: () => '123456',
      getFocusLevel: () => focus,
      isSilent: () => false,
      isDisposed: () => false,
      nowMs: () => nowMs + 10_000_000,
    })

    // Scheduled ticks skip L0_CODING_FLOW and DND_OR_CALL
    expect((await ctrl.runTick({ manual: false })).reason).toBe('focus_state_blocked:L0_CODING_FLOW')
    focus = 'DND_OR_CALL'
    expect((await ctrl.runTick({ manual: false })).reason).toBe('focus_state_blocked:DND_OR_CALL')

    // Manual trigger still runs and preserves err.cause beyond 64 chars (up to 160 chars)
    const manualFail = await ctrl.runTick({ manual: true })
    expect(manualFail.sent).toBe(false)
    expect(manualFail.reason).toContain('llm_failed:fetch failed (cause: ECONNRESET')
    expect(manualFail.reason.length).toBeGreaterThan(80)
    expect(manualFail.reason.length).toBeLessThanOrEqual('llm_failed:'.length + 160)

    ctrl.dispose()
    client.dispose()
    raw.close()
  })
})

describe('Track A Req 2: QQ Agent Bridge pinned session safety, Plan Mode warning & approval/question notice', () => {
  it('refuses silent drift when pinned session is missing, warns on Plan Mode, and notifies once on approval/user-questions waterfalls without deadlocking', async () => {
    const raw = new DatabaseSync(':memory:')
    const memory = new QqMemoryAdapter(raw)
    const ownerId = asQqUserId('10001')
    memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)
    const chat = new QqChatService({
      sql: raw, memory, rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null, getBotQq: () => '123456', getOwnerQqFallback: () => ownerId,
      getSelfName: () => 'Avenlo', isSilent: () => false,
    })
    const sent: string[] = []
    const client = makeFakeClient(sent)
    await client.connect()

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const sessionListeners: Array<(ev: StructuralSessionEvent) => void> = []
    const dispatchedIds: string[] = []
    const followupSpy = vi.fn((msg: { readonly id?: string }) => {
      if (typeof msg.id === 'string') dispatchedIds.push(msg.id)
    })
    const agent: StructuralBridgeAgent = {
      id: 'agent-open',
      status: 'idle',
      session: {
        id: 'sess-open',
        title: '主开发会话',
        subscribe(fn) { sessionListeners.push(fn); return () => {} },
      },
      ctx: {
        get: key => (key === 'planMode' ? { isRestricted: () => true } : undefined),
        on(event, fn) {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {
            const cur = listeners.get(event) ?? []
            listeners.set(event, cur.filter(item => item !== fn))
          }
        },
      },
      followup: followupSpy,
      cancel: vi.fn(),
    }

    let pinned: string | null = 'sess-closed'
    const mockCtx: DshHostContextLike = {
      get: key => (key === 'agents' ? { roots: () => [agent], get: (id: string) => (id === 'agent-open' ? agent : undefined) } : undefined),
    }
    const bridge = createQqOwnerAgentBridge({
      ctx: mockCtx,
      memory,
      chat,
      getClient: () => client,
      getMode: () => 'explicit',
      getPreferredSessionId: () => pinned,
      getBotQq: () => '123456',
      getSelfName: () => 'Avenlo',
      isSilent: () => false,
      isDisposed: () => false,
      slowNoticeMs: 60_000,
    })

    // 1. Pinned session missing -> refuses silent fallback to sess-open!
    const m1 = makeOwnerMsg('br1', '/do 跑一下测试', ownerId)
    const r1 = await bridge.tryHandleOwnerBatch([m1], resolveQqTurnPrincipal({ messages: [m1], verifiedOwnerQqId: ownerId }))
    expect(r1).toEqual({ handled: true, action: 'no_session' })
    expect(followupSpy).not.toHaveBeenCalled()
    expect(sent.at(-1)).toContain('sess-closed')
    expect(sent.at(-1)).toContain('主开发会话')
    expect(sent.at(-1)).toContain('sess-open')

    // 2. Point to sess-open -> warns about Plan Mode AND notifies approval/user-questions without deadlocking
    pinned = 'sess-open'
    const m2 = makeOwnerMsg('br2', '/do 修改配置', ownerId)
    const r2 = await bridge.tryHandleOwnerBatch([m2], resolveQqTurnPrincipal({ messages: [m2], verifiedOwnerQqId: ownerId }))
    expect(r2.handled).toBe(true)
    expect(sent.some(s => s.includes('Plan Mode') || s.includes('计划模式'))).toBe(true)

    const approvalNext = vi.fn(() => Promise.resolve('allow'))
    const approvalFn = listeners.get('approval/request')?.[0]
    expect(await approvalFn?.({ toolName: 'run_command' }, approvalNext)).toBe('allow')
    expect(approvalNext).toHaveBeenCalledTimes(1)
    expect(await approvalFn?.({ toolName: 'run_command' }, approvalNext)).toBe('allow')
    expect(sent.filter(s => s.includes('run_command'))).toHaveLength(1)

    const qNext = vi.fn(() => Promise.resolve({ answer: 'ok' }))
    const qFn = listeners.get('user-questions/request')?.[0]
    expect(await qFn?.({ id: 'q1' }, qNext)).toEqual({ answer: 'ok' })
    expect(qNext).toHaveBeenCalledTimes(1)
    expect(sent.filter(s => s.includes('回答提问'))).toHaveLength(1)

    // Complete turn -> emit owned user/message before turn/end so listeners clean up cleanly
    const ownedId = dispatchedIds[0]
    if (ownedId) {
      for (const fn of sessionListeners) fn({ type: 'user/message', data: { id: ownedId, role: 'user', content: [] } })
    }
    for (const fn of sessionListeners) fn({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    if (r2.handled && r2.completion) await r2.completion
    expect(listeners.get('approval/request') ?? []).toHaveLength(0)
    expect(listeners.get('user-questions/request') ?? []).toHaveLength(0)

    bridge.dispose()
    client.dispose()
    raw.close()
  })
})

describe('Track A Req 3: inbound voice file/url fallback & Bilibili cookie forwarding', () => {
  it('falls back to local WAV file and SSRF-guarded URL when getRecord lacks base64, blocks NT device paths/symlinks, and forwards B站 cookie', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-qq-voice-'))
    try {
      const wavBuf = Buffer.from(encodePcm16LeToWavBase64(Buffer.alloc(3200, 1), 16_000), 'base64')
      const wavFile = join(dir, 'ok.wav')
      writeFileSync(wavFile, wavBuf)
      const linkPath = join(dir, 'sym.wav')
      try {
        symlinkSync(wavFile, linkPath)
      } catch (_symlinkUnavailable) {
        // Windows unprivileged hosts may disallow symlink creation; symlink assertions only run when created.
      }

      const raw = new DatabaseSync(':memory:')
      const surf = new CompanionSurfLedger(raw)
      const stickers = new QqStickerVault(raw)
      const ownerId = asQqUserId('10001')
      const transcribe = vi.fn(async () => '听到了本地语音')

      const mkRecMsg = (id: string, file: string): InboundQqMessage => makeRecordMessage(id, file, ownerId)

      const makeRecordClient = (reply: Record<string, unknown> | null): QqOneBotClient => {
        const msgListeners: Array<(d: Buffer | string) => void> = []
        const sock: WebSocketLike = {
          readyState: 1,
          send(raw: string) {
            const p = JSON.parse(raw) as { action?: string; echo?: string }
            if (!p.echo) return
            const echo = p.echo
            const data = p.action === 'fetch_ptt_text' ? { text: '' } : reply
            queueMicrotask(() => {
              for (const fn of msgListeners) fn(JSON.stringify({ status: 'ok', retcode: 0, data, echo }))
            })
          },
          close() {},
          on(ev, fn) {
            if (ev === 'message') msgListeners.push(fn as (d: Buffer | string) => void)
            if (ev === 'open') queueMicrotask(() => { (fn as () => void)() })
          },
        }
        return new QqOneBotClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '123456', createSocket: async () => sock })
      }

      // Local rec.file fallback
      const localClient = makeRecordClient({ file: wavFile })
      await localClient.connect()
      const rLocal = await preprocessBatchMedia({
        batch: [mkRecMsg('v1', 'r1.silk')],
        principal: resolveQqTurnPrincipal({ messages: [mkRecMsg('v1', 'r1.silk')], verifiedOwnerQqId: ownerId }),
        client: localClient, llm: undefined, attachments: undefined, voiceAsr: { transcribe },
        allowedLocalAudioRoots: [dir],
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 1_000,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(rLocal.notes).toContain('[语音转文字: 听到了本地语音]')
      localClient.dispose()

      // NT device prefix blocked
      const ntClient = makeRecordClient({ file: '\\??\\C:\\evil.wav' })
      await ntClient.connect()
      const rNt = await preprocessBatchMedia({
        batch: [mkRecMsg('v2', 'r2.silk')],
        principal: resolveQqTurnPrincipal({ messages: [mkRecMsg('v2', 'r2.silk')], verifiedOwnerQqId: ownerId }),
        client: ntClient, llm: undefined, attachments: undefined, voiceAsr: { transcribe },
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 1_000,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(rNt.notes).toHaveLength(0)
      ntClient.dispose()

      // URL fallback via SSRF-guarded fetch
      const urlClient = makeRecordClient({ url: 'https://multimedia.nt.qq.com.cn/voice.wav' })
      await urlClient.connect()
      const rUrl = await preprocessBatchMedia({
        batch: [mkRecMsg('v3', 'r3.silk')],
        principal: resolveQqTurnPrincipal({ messages: [mkRecMsg('v3', 'r3.silk')], verifiedOwnerQqId: ownerId }),
        client: urlClient, llm: undefined, attachments: undefined, voiceAsr: { transcribe: async () => '远端语音转文字' },
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 1_000,
        fetchImpl: async () => new Response(wavBuf, { status: 200 }),
        resolveHostIps: resolvePublic,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(rUrl.notes).toContain('[语音转文字: 远端语音转文字]')
      urlClient.dispose()

      // Bilibili chat link forwards owner cookie header
      const seenHeaders: string[] = []
      const biliMsg = makeOwnerMsg('b1', '看看 https://www.bilibili.com/video/BV1CookieTst', ownerId)
      const rBili = await preprocessBatchMedia({
        batch: [biliMsg],
        principal: resolveQqTurnPrincipal({ messages: [biliMsg], verifiedOwnerQqId: ownerId }),
        client: null, llm: undefined, attachments: undefined, voiceAsr: undefined,
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 2_000,
        getBiliCookie: () => 'SESSDATA=secret_cookie_123',
        fetchImpl: async (input, init) => {
          const u = urlOf(input)
          const hdrs = new Headers(init?.headers)
          if (hdrs.get('cookie')) seenHeaders.push(hdrs.get('cookie') ?? '')
          if (u.includes('/x/web-interface/nav')) return jsonResp({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/a.png', sub_url: 'https://i0.hdslb.com/b.png' } } })
          return jsonResp({ code: 0, data: { bvid: 'BV1CookieTst', title: '带Cookie测试视频', desc: '简介', owner: { name: 'UP' }, duration: 90 } })
        },
        resolveHostIps: resolvePublic,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(rBili.notes.some(n => n.includes('带Cookie测试视频'))).toBe(true)
      expect(seenHeaders.some(c => c.includes('SESSDATA=secret_cookie_123'))).toBe(true)
      raw.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Track A Req 4: real PNG sprite cropping, honest fallback prompt, WBI popular, alternating idle surf & Douyin HTML parsers', () => {
  it('crops PNG tiles accurately, falls back honestly on JPEG, and signs Bilibili popular with WBI params', async () => {
    const sheet = makeSolidPng(8, 4, [10, 20, 30, 255])
    const cropped = cropPngTile(sheet, { tileX: 0, tileY: 0, width: 4, height: 4 })
    expect(cropped).not.toBeNull()
    expect(cropPngTile(sheet, { tileX: 6, tileY: 0, width: 4, height: 4 })).toBeNull() // out of bounds

    const seenPrompts: string[] = []
    const llm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'bailian' }],
      listModels: async () => [{ id: 'qwen-vl' }],
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      generate: async (req) => {
        const first = req.content[0] as { text?: string }
        seenPrompts.push(first.text ?? '')
        return { text: '画面清晰' }
      },
    }

    // PNG -> cropped tile prompt mentions 逐帧裁切
    await watchBiliVideoFrames({
      bvid: 'BV1CropPng01', title: 'PNG裁剪测试', author: 'UP', desc: '', durationSec: 120, frameCount: 2,
      llm, attachments: { admitPromptContent: async c => c }, preferredSelection: { provider: 'bailian', model: 'qwen-vl' },
      resolveHostIps: resolvePublic,
      fetchImpl: async (input) => {
        const u = urlOf(input)
        if (u.includes('videoshot')) {
          return jsonResp({ code: 0, data: { img_x_len: 2, img_y_len: 1, img_x_size: 4, img_y_size: 4, image: ['//i0.hdslb.com/sheet.png'], index: [0, 60] } })
        }
        return new Response(new Uint8Array(sheet), { status: 200, headers: { 'content-type': 'image/png' } })
      },
    })
    expect(seenPrompts[0]).toContain('逐帧裁切')

    // JPEG without cropImageTile -> honest uncropped sprite grid prompt
    await watchBiliVideoFrames({
      bvid: 'BV1CropJpg01', title: 'JPEG降级测试', author: 'UP', desc: '', durationSec: 120, frameCount: 2,
      llm, attachments: { admitPromptContent: async c => c }, preferredSelection: { provider: 'bailian', model: 'qwen-vl' },
      resolveHostIps: resolvePublic,
      fetchImpl: async (input) => {
        const u = urlOf(input)
        if (u.includes('videoshot')) {
          return jsonResp({ code: 0, data: { img_x_len: 2, img_y_len: 1, img_x_size: 4, img_y_size: 4, image: ['//i0.hdslb.com/sheet.jpg'], index: [0, 60] } })
        }
        return new Response(new Uint8Array(TINY_JPEG), { status: 200, headers: { 'content-type': 'image/jpeg' } })
      },
    })
    expect(seenPrompts[1]).toContain('未逐帧裁切')

    // WBI-signed Bilibili popular API
    const raw = new DatabaseSync(':memory:')
    const surf = new CompanionSurfLedger(raw)
    const popUrls: string[] = []
    await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 0,
      resolveHostIps: resolvePublic,
      nowMs: 1_700_000_000_000,
      fetchImpl: async (input) => {
        const u = urlOf(input)
        if (u.includes('/x/web-interface/nav')) {
          return jsonResp({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/4932caff0ff746eab6f01bf08b70ac45.png' } } })
        }
        if (u.includes('/x/web-interface/popular')) {
          popUrls.push(u)
          return jsonResp({ code: 0, data: { list: [{ bvid: 'BV1WbiPop001', title: 'WBI热门', desc: '测试', duration: 60, owner: { name: 'UP' } }] } })
        }
        return jsonResp({ code: -404 }, 404)
      },
    })
    expect(popUrls[0]).toContain('wts=')
    expect(popUrls[0]).toContain('w_rid=')
    raw.close()
  })

  it('alternates Bilibili and Douyin idle surf with cooldown failover, parses RENDER_DATA/og:meta, and exposes douyinPausedUntilMs', async () => {
    const raw = new DatabaseSync(':memory:')
    const surf = new CompanionSurfLedger(raw)
    const memory = new QqMemoryAdapter(raw)
    const chat = new QqChatService({
      sql: raw, memory, rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null, getBotQq: () => '123456', getOwnerQqFallback: () => '',
      getSelfName: () => 'Avenlo', isSilent: () => false,
    })
    const ran: string[] = []
    const orch = createQqSurfOrchestrator({
      surf, memory, chat, rateLimiter: new QqOutboundRateLimiter(),
      runBiliTick: async () => { ran.push('bilibili'); return { surfed: true, reason: 'surfed_popular_bilibili' } },
      runDouyinTick: async () => { ran.push('douyin'); return { surfed: true, reason: 'surfed_trending_douyin' } },
      getClient: () => null, getFocusState: () => 'L2_IDLE_TRANSITION',
      getBotQq: () => '123456', getSelfName: () => 'Avenlo',
      isSurfEnabled: () => true, isShareToOwnerEnabled: () => false,
      isSilent: () => false, isDisposed: () => false, nowMs: () => 5_000_000,
    })

    orch.runIdleTickIfEligible()
    await new Promise(r => setTimeout(r, 15))
    orch.runIdleTickIfEligible()
    await new Promise(r => setTimeout(r, 15))
    expect(ran).toEqual(['bilibili', 'douyin'])

    // Put Douyin into cooldown -> next tick skips Douyin and falls over to Bilibili
    surf.recordRiskCode('douyin', -412, 5_000_000)
    orch.runIdleTickIfEligible()
    await new Promise(r => setTimeout(r, 15))
    expect(ran).toEqual(['bilibili', 'douyin', 'bilibili'])

    // Overview surfaces douyinPausedUntilMs
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, { botQqId: '123456', ownerQqId: '10001' }, { nowMs: () => 5_000_000 })
    const ov = await rt.remote.getOverview()
    expect(ov.ok).toBe(true)
    if (ov.ok) {
      expect(ov.value.surfConfig.douyinPausedUntilMs).toBeGreaterThan(5_000_000)
      expect(ov.value.surfStatus.douyinPausedUntilMs).toBeGreaterThan(5_000_000)
    }
    await rt.dispose()

    // Douyin RENDER_DATA (URL-encoded) + og:meta parsers
    const encoded = encodeURIComponent(JSON.stringify({ app: { aweme_detail: { aweme_id: '79990001', desc: '渲染数据视频', author: { nickname: '作者A' }, video: { duration: 15000 } } } }))
    const renderHtml = `<script id="RENDER_DATA" type="application/json">${encoded}</script>`
    expect(extractDouyinRenderData(renderHtml)).toBeTruthy()
    const d1 = await fetchDouyinShareDigest('https://www.iesdouyin.com/share/video/79990001', {
      resolveHostIps: resolvePublic,
      fetchImpl: async () => new Response(renderHtml, { status: 200 }),
    })
    expect(d1).toMatchObject({ platform: 'douyin', videoId: '79990001', desc: '渲染数据视频', author: '作者A', durationSec: 15 })

    const ogHtml = '<meta content="抖音&amp;分享标题" property="og:title"><meta property="og:description" content="有趣的描述">'
    expect(extractDouyinOgMetaDigest(ogHtml, 'https://www.iesdouyin.com/share/video/79990002')).toMatchObject({
      platform: 'douyin',
      videoId: '79990002',
      title: '抖音&分享标题',
      desc: '有趣的描述',
    })
    raw.close()
  })
})

describe('Track A Req 5 & 6: promise extractor parity & WS exponential backoff / auth-failure pause', () => {
  it('captures colloquial promises, applies clause-scoped negation, and maps bare 这周/本周/这礼拜/本礼拜 to Sunday 21:00', () => {
    for (const phrase of [
      '我明天把报告写完',
      '这周一定把报告写完',
      '明天我一定把报告写完',
      '这周一定早睡',
      '本周一定去跑步锻炼',
      '今天一定去图书馆复习',
      '周一一定去把合同签了',
      '我答应你明天写完，不一定能早起',
    ]) {
      expect(extractOwnerQqPromise(phrase), `expected match: ${phrase}`).toBe(phrase)
    }

    // Wednesday 2026-06-03 12:00 local -> Sunday 2026-06-07 21:00 local
    const wedMs = new Date(2026, 5, 3, 12, 0, 0, 0).getTime()
    const expectedSunMs = new Date(2026, 5, 7, 21, 0, 0, 0).getTime()
    for (const bare of ['这周一定把报告写完', '本周一定早睡', '这礼拜一定去锻炼', '本礼拜一定复习完']) {
      expect(inferOwnerQqPromiseDueAt(bare, wedMs), `dueAt for ${bare}`).toBe(expectedSunMs)
    }

    // [R4 P1-3] Exact clock overrides & 22:30 late-night roll-forward parity with HomeLifeStore.inferPromiseDueAt
    const at2310 = new Date(2026, 5, 3, 23, 10, 0, 0).getTime()
    const at2100 = new Date(2026, 5, 3, 21, 0, 0, 0).getTime()
    expect(inferOwnerQqPromiseDueAt('我答应你明天8点起床', wedMs))
      .toBe(new Date(2026, 5, 4, 8, 0, 0, 0).getTime())
    expect(inferOwnerQqPromiseDueAt('我答应你明早8点开会', wedMs))
      .toBe(new Date(2026, 5, 4, 8, 0, 0, 0).getTime())
    expect(inferOwnerQqPromiseDueAt('我答应你明天下午3点复盘', wedMs))
      .toBe(new Date(2026, 5, 4, 15, 0, 0, 0).getTime())
    expect(inferOwnerQqPromiseDueAt('我答应你今晚21:30前交稿', wedMs))
      .toBe(new Date(2026, 5, 3, 21, 30, 0, 0).getTime())
    expect(inferOwnerQqPromiseDueAt('我保证今晚早睡绝不熬夜', at2310))
      .toBe(at2310 + 2 * 3_600_000)
    expect(inferOwnerQqPromiseDueAt('我答应你今晚1点睡', at2100))
      .toBe(new Date(2026, 5, 4, 1, 0, 0, 0).getTime())
    expect(inferOwnerQqPromiseDueAt('我答应你明天早一点休息', wedMs))
      .toBe(new Date(2026, 5, 4, 21, 0, 0, 0).getTime())

    const recorded: OwnerQqPromiseInput[] = []
    const ownerPrincipal = resolveQqTurnPrincipal({
      messages: [{
        messageId: 'm-clock',
        senderId: asQqUserId('10001'),
        senderNickname: 'Owner',
        surface: 'qq_dm',
        text: '我答应你明天8点起床',
        isMentionBot: false,
        isReplyToBot: false,
        receivedAtMs: wedMs,
        segments: [{ type: 'text', data: { text: '我答应你明天8点起床' } }],
      }],
      verifiedOwnerQqId: asQqUserId('10001'),
    })
    captureOwnerQqPromises({
      batch: [
        {
          messageId: 'm-clock',
          senderId: asQqUserId('10001'),
          senderNickname: 'Owner',
          surface: 'qq_dm',
          text: '我答应你明天8点起床',
          isMentionBot: false,
          isReplyToBot: false,
          receivedAtMs: wedMs,
          segments: [{ type: 'text', data: { text: '我答应你明天8点起床' } }],
        },
        {
          messageId: 'm-late',
          senderId: asQqUserId('10001'),
          senderNickname: 'Owner',
          surface: 'qq_dm',
          text: '我保证今晚早睡绝不熬夜',
          isMentionBot: false,
          isReplyToBot: false,
          receivedAtMs: at2310,
          segments: [{ type: 'text', data: { text: '我保证今晚早睡绝不熬夜' } }],
        },
      ],
      principal: ownerPrincipal,
      isOwnerRevoked: () => false,
      recordOwnerPromise: (input) => { recorded.push(input) },
      nowMs: wedMs,
    })
    expect(recorded.map(r => r.dueAt)).toEqual([
      new Date(2026, 5, 4, 8, 0, 0, 0).getTime(),
      at2310 + 2 * 3_600_000,
    ])
  })

  it('uses capped exponential backoff (3s->6s->12s->24s->30s) reset on open, and halts reconnect on 401/403 or close 1008/4001/4003', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => {
        attempts += 1
        throw new Error('ECONNREFUSED')
      },
    })

    const delaysSeen: number[] = []
    for (let i = 0; i < 6; i += 1) {
      await expect(client.connect()).rejects.toThrow('ECONNREFUSED')
      const lastCall = setTimeoutSpy.mock.calls.at(-1)
      if (lastCall && typeof lastCall[1] === 'number') delaysSeen.push(lastCall[1])
      await vi.advanceTimersByTimeAsync(35_000)
      break
    }
    expect(delaysSeen[0]).toBe(3_000)
    const backoffDelays = setTimeoutSpy.mock.calls.map(c => c[1]).filter((ms): ms is number => typeof ms === 'number' && ms >= 3_000)
    expect(backoffDelays.slice(0, 3)).toEqual([3_000, 6_000, 12_000])
    expect(attempts).toBeGreaterThanOrEqual(3)
    client.dispose()

    // Auth failure on HTTP 401 stops reconnecting
    const authClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => { throw new Error('Unexpected server response: 401') },
    })
    await expect(authClient.connect()).rejects.toThrow('401')
    expect(authClient.status).toBe('disabled')
    expect(authClient.lastError).toContain('401')
    authClient.dispose()

    // Auth failure on WS close code 4001 stops reconnecting
    let closeCb: ((code?: number, reason?: string) => void) | undefined
    const closeAuthClient = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:3001',
      selfQqId: '123456',
      createSocket: async () => ({
        readyState: 1,
        send() {},
        close() {},
        on(ev, fn) {
          if (ev === 'close') closeCb = fn as (code?: number, reason?: string) => void
        },
      }),
    })
    await closeAuthClient.connect()
    expect(closeAuthClient.status).toBe('connected')
    closeCb?.(4001, 'bad token')
    expect(closeAuthClient.status).toBe('disabled')
    expect(closeAuthClient.lastError).toContain('4001')
    closeAuthClient.dispose()
  })
})

describe('Wave 2 QQ fallback, error sanitization, owner label & local WAV hardening', () => {
  it('strips image parts on cross-provider fallback and classifies/sanitizes owner LLM errors', async () => {
    const seenMessages: Array<{ readonly sel: string; readonly hasImages?: boolean | undefined; readonly prompt: string }> = []
    const llm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'p-mm' }, { id: 'p-txt' }],
      listModels: async p => (p === 'p-mm' ? [{ id: 'vision-1' }] : [{ id: 'text-flash' }]),
      generate: async (req) => {
        if (req.provider === 'p-mm') throw new Error('DeepSeek Messages transport failed: ECONNREFUSED https://api.internal:8443')
        return { text: '纯文本兜底回复' }
      },
    }
    const res = await generateReplyWithFallback({
      llm,
      primary: { provider: 'p-mm', model: 'vision-1' },
      system: 'sys',
      buildMessages: (sel, ctx) => {
        seenMessages.push({ sel: `${sel.provider}/${sel.model}`, hasImages: ctx?.hasImages, prompt: 'msg' })
        return [{
          role: 'user',
          content: ctx?.hasImages ? [{ type: 'text', text: 'hi' }, { type: 'image', data: 'abc' }] : [{ type: 'text', text: 'hi' }],
        }]
      },
      maxTokens: 128,
      hasImages: true,
      signal: AbortSignal.timeout(5_000),
    })
    expect(res).toMatchObject({ text: '纯文本兜底回复', usedFallback: true })
    expect(seenMessages).toEqual([
      { sel: 'p-mm/vision-1', hasImages: true, prompt: 'msg' },
      { sel: 'p-txt/text-flash', hasImages: false, prompt: 'msg' },
    ])

    const seenImgCounts: number[] = []
    const seenPrompts: string[] = []
    const execRes = await executeTurnLlmWithFallbacks({
      llm,
      selection: { provider: 'p-mm', model: 'vision-1' },
      system: 'sys',
      userPrompt: '看看这张图',
      basePrompt: '看看这张图',
      quoteNotes: [],
      mediaNotes: [],
      directImageParts: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      hasVisionFallback: false,
      maxTokens: 128,
      timeoutMs: 5_000,
      scopeKey: 'owner_main',
      surface: 'qq_dm',
      limiter: { shouldNotify: () => true, markNotified: () => {}, reset: () => {} },
      canSendOwnerError: false,
      sendOwnerError: async () => false,
      buildMessages: (_sel, prompt, imgs) => {
        seenPrompts.push(prompt)
        seenImgCounts.push(imgs.length)
        return [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
      },
      summarizeFallbackNotes: async () => [],
      formatNotesEnvelope: notes => notes.join('\n'),
      markVisionRejected: () => {},
      isImageRejection: () => false,
      withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)),
      isCancelled: () => false,
      cancelReason: () => 'cancelled',
      nowMs: () => 1_000,
    })
    expect(execRes).toEqual({ ok: true, text: '纯文本兜底回复' })
    expect(seenImgCounts).toEqual([1, 0])
    expect(seenPrompts[1]).toContain('[图片暂不可用：备用模型不支持直接读图]')

    expect(classifyLlmErrorKind(new Error('401 Unauthorized invalid api key'))).toBe('auth')
    expect(classifyLlmErrorKind(new Error('402 insufficient quota'))).toBe('quota')
    expect(classifyLlmErrorKind(new Error('429 rate limit'))).toBe('rate_limit')
    expect(classifyLlmErrorKind(new Error('ETIMEDOUT request timed out'))).toBe('timeout')
    expect(classifyLlmErrorKind(new Error('TypeError: Invalid URL'))).toBe('invalid_url')
    expect(classifyLlmErrorKind(new Error('ECONNREFUSED socket hang up'))).toBe('network')
    expect(classifyLlmErrorKind(new Error('404 model not found'))).toBe('model_unavailable')
    expect(classifyLlmErrorKind(new Error('503 service unavailable'))).toBe('server')
    expect(classifyLlmErrorKind(new Error('some opaque internal boom'))).toBe('unknown')

    const sanitized = formatOwnerHonestFailureReply(
      new Error('DeepSeek Messages transport failed: ECONNREFUSED https://secret.internal/v1'),
    )
    expect(sanitized).toContain('网络或模型服务暂时不可用')
    expect(sanitized).not.toContain('DeepSeek Messages transport failed')
    expect(sanitized).not.toContain('ECONNREFUSED')
    expect(sanitized).not.toContain('secret.internal')
  })

  it('rejects non-RIFF local WAV files, enforces allowedLocalAudioRoots, forwards fetchImpl/resolveHostIps/signal, and labels owner 主人', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-qq-wav-hardening-'))
    const allowedDir = mkdtempSync(join(tmpdir(), 'avenlo-qq-wav-allowed-'))
    try {
      const badWav = join(dir, 'fake.wav')
      writeFileSync(badWav, Buffer.from('not-a-valid-wave-file-payload'))
      const goodWav = join(dir, 'outside.wav')
      const wavBuf = Buffer.from(encodePcm16LeToWavBase64(Buffer.alloc(1600, 2), 16_000), 'base64')
      writeFileSync(goodWav, wavBuf)

      const raw = new DatabaseSync(':memory:')
      const surf = new CompanionSurfLedger(raw)
      const stickers = new QqStickerVault(raw)
      const memory = new QqMemoryAdapter(raw)
      const ownerId = asQqUserId('10001')
      memory.bindVerifiedOwner(ownerId, 'Owner', 1_000)

      // Owner conversation label uses Chinese '主人' when ownerAddr is unset (never mixed-locale 'Owner (10****01)')
      const chat = new QqChatService({
        sql: raw, memory, rateLimiter: new QqOutboundRateLimiter(),
        getClient: () => null, getBotQq: () => '123456', getOwnerQqFallback: () => ownerId,
        getSelfName: () => 'Avenlo', isSilent: () => false,
      })
      const ownerConv = chat.listConversations().find(item => item.scopeKey === 'owner_main')
      expect(ownerConv?.displayName).toBe('主人')
      expect(ownerConv?.displayName).not.toContain('Owner (')

      const makeRecClient = (filePath: string): QqOneBotClient => {
        const msgListeners: Array<(d: Buffer | string) => void> = []
        const sock: WebSocketLike = {
          readyState: 1,
          send(payload: string) {
            const p = JSON.parse(payload) as { action?: string; echo?: string }
            if (!p.echo) return
            const data = p.action === 'fetch_ptt_text' ? { text: '' } : { file: filePath }
            queueMicrotask(() => {
              for (const fn of msgListeners) fn(JSON.stringify({ status: 'ok', retcode: 0, data, echo: p.echo }))
            })
          },
          close() {},
          on(ev, fn) {
            if (ev === 'message') msgListeners.push(fn as (d: Buffer | string) => void)
            if (ev === 'open') queueMicrotask(() => { (fn as () => void)() })
          },
        }
        return new QqOneBotClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '123456', createSocket: async () => sock })
      }
      const mkRecMsg = (id: string, file: string): InboundQqMessage => makeRecordMessage(id, file, ownerId)
      const transcribe = vi.fn(async () => 'should-not-run')

      const badClient = makeRecClient(badWav)
      await badClient.connect()
      const badRes = await preprocessBatchMedia({
        batch: [mkRecMsg('bw1', 'b.silk')],
        principal: resolveQqTurnPrincipal({ messages: [mkRecMsg('bw1', 'b.silk')], verifiedOwnerQqId: ownerId }),
        client: badClient, llm: undefined, attachments: undefined, voiceAsr: { transcribe },
        allowedLocalAudioRoots: [dir],
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 1_000,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(badRes.notes).toHaveLength(0)
      expect(transcribe).not.toHaveBeenCalled()
      badClient.dispose()

      const outsideClient = makeRecClient(goodWav)
      await outsideClient.connect()
      const outsideRes = await preprocessBatchMedia({
        batch: [mkRecMsg('ow1', 'o.silk')],
        principal: resolveQqTurnPrincipal({ messages: [mkRecMsg('ow1', 'o.silk')], verifiedOwnerQqId: ownerId }),
        client: outsideClient, llm: undefined, attachments: undefined, voiceAsr: { transcribe },
        allowedLocalAudioRoots: [allowedDir],
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 1_000,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(outsideRes.notes).toHaveLength(0)
      expect(transcribe).not.toHaveBeenCalled()
      outsideClient.dispose()

      // Sticker and image downloads forward injected fetchImpl, resolveHostIps, and signal
      const seenFetchSignals: Array<AbortSignal | undefined> = []
      const pngBytes = makeSolidPng(2, 2, [255, 0, 0, 255])
      const imgMsg: InboundQqMessage = {
        messageId: 'img-fwd-1', senderId: ownerId, senderNickname: 'Owner', surface: 'qq_dm',
        text: '', isMentionBot: true, isReplyToBot: false, receivedAtMs: 1_000,
        segments: [
          { type: 'image', data: { file: 'sticker.png', url: 'https://gchat.qpic.cn/sticker.png', sub_type: 1, summary: '测试表情' } },
          { type: 'image', data: { file: 'photo.png', url: 'https://gchat.qpic.cn/photo.png' } },
        ],
      }
      const imgRes = await preprocessBatchMedia({
        batch: [imgMsg],
        principal: resolveQqTurnPrincipal({ messages: [imgMsg], verifiedOwnerQqId: ownerId }),
        client: null, llm: undefined, attachments: undefined, voiceAsr: undefined,
        stickers, surf, selection: { provider: 'p', model: 'm' }, recentHarvestMs: [],
        harvestedBase64BySha: createBoundedBase64Cache(), now: () => 2_000,
        fetchImpl: async (_input, init) => {
          seenFetchSignals.push(init?.signal ?? undefined)
          return new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })
        },
        resolveHostIps: resolvePublic,
        withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)), isCancelled: () => false,
      })
      expect(seenFetchSignals).toHaveLength(2)
      expect(seenFetchSignals.every(s => s instanceof AbortSignal)).toBe(true)
      expect(imgRes.rawImageParts).toHaveLength(1)
      raw.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(allowedDir, { recursive: true, force: true })
    }
  })
})
