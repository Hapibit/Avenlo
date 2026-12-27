import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as mediaGuard from '../src/media-guard.ts'
import { toSurfItemView } from '../src/remote-helpers.ts'
import {
  asQqGroupId,
  asQqUserId,
  clearVisionRouteCache,
  CompanionSurfLedger,
  createAvenloQqRuntime,
  createBoundedBase64Cache,
  createCompanionPromiseRecorder,
  createQqTurnPipeline,
  extractAssistantQqPromise,
  extractOwnerQqPromise,
  fetchDouyinShareDigest,
  looksLikeSecretText,
  preprocessBatchMedia,
  QqMemoryAdapter,
  QqStickerVault,
  resolveQqTurnPrincipal,
  runDouyinIdleSurfTick,
  runIdleSurfTick,
  type DshHostContextLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type WebSocketLike,
} from '../src/runtime.ts'

const TINY_VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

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

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  clearVisionRouteCache()
  vi.restoreAllMocks()
})

describe('Wave 2: surfFrameCount persistence, validation, and overview contract', () => {
  it('validates surfFrameCount (0..8), persists across restart, and populates overview.surfConfig.frameCount', async () => {
    const raw = new DatabaseSync(':memory:')
    const ctx: DshHostContextLike = { avenloCoreDb: raw }
    const rt1 = createAvenloQqRuntime(ctx, { botQqId: '123456', ownerQqId: '10001' })

    const ov1 = await rt1.remote.getOverview()
    expect(ov1.ok).toBe(true)
    if (ov1.ok) {
      expect(ov1.value.surfConfig.frameCount).toBe(4)
    }

    // Rejects out-of-range and non-integer values
    for (const bad of [-1, 9, 2.5]) {
      const badRes = await rt1.remote.saveSettings({
        expectedRevision: ov1.ok ? ov1.value.revision : 1,
        surfFrameCount: bad,
      })
      expect(badRes.ok).toBe(false)
      if (!badRes.ok) {
        expect(badRes.code).toBe('VALIDATION_ERROR')
        expect(badRes.fieldErrors?.surfFrameCount).toBeTruthy()
      }
    }

    // Saves valid frameCount = 6 and persists across a fresh runtime restart
    const saved = await rt1.remote.saveSettings({
      expectedRevision: ov1.ok ? ov1.value.revision : 1,
      surfEnabled: true,
      surfFrameCount: 6,
    })
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      expect(saved.value.surfConfig.frameCount).toBe(6)
    }
    await rt1.dispose()

    const rt2 = createAvenloQqRuntime(ctx, { botQqId: '123456', ownerQqId: '10001' })
    const ov2 = await rt2.remote.getOverview()
    expect(ov2.ok).toBe(true)
    if (ov2.ok) {
      expect(ov2.value.surfConfig.frameCount).toBe(6)
      expect(ov2.value.surfConfig.enabled).toBe(true)
    }
    await rt2.dispose()
    raw.close()
  })
})

describe('Wave 2: Bilibili frame-watching (frames_vision / videoshot_only / metadata_only) and legacy migration', () => {
  const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']

  it('samples 4 frames via videoshot + sprite sheet + dynamic vision model, persists full metadata, and degrades cleanly for frameCount=0 or no vision model', async () => {
    const raw = new DatabaseSync(':memory:')
    const surf = new CompanionSurfLedger(raw)
    const fetchedUrls: string[] = []

    const mkBiliFetch = (bvid: string, title: string): typeof fetch => async (input) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      fetchedUrls.push(url)
      if (url.includes('/x/web-interface/popular')) {
        return jsonResp({
          code: 0,
          data: {
            list: [{
              bvid,
              title,
              desc: '视频原始简介内容',
              duration: 200,
              owner: { name: '科学小up' },
            }],
          },
        })
      }
      if (url.includes('/x/player/videoshot')) {
        return jsonResp({
          code: 0,
          data: {
            img_x_len: 10,
            img_y_len: 10,
            img_x_size: 160,
            img_y_size: 90,
            image: ['//i0.hdslb.com/bfs/videoshot/sheet0.png'],
            index: [0, 20, 40, 60, 80, 100, 120, 140, 160, 180],
          },
        })
      }
      if (url.includes('i0.hdslb.com/bfs/videoshot/sheet0.png')) {
        return new Response(TINY_VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return jsonResp({ code: -404 }, 404)
    }

    // 1. Bailian-only host with qwen-vl-max vision fallback -> frames_vision
    const bailianLlm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'bailian' }],
      listModels: async () => [{ id: 'qwen-plus' }, { id: 'qwen-vl-max' }],
      resolveModelInfo: async (provider, model) => {
        if (provider === 'deepseek-official') throw new Error('Must never probe unconfigured deepseek-official')
        return model === 'qwen-vl-max' ? { inputModalities: ['text', 'image'] } : { inputModalities: ['text'] }
      },
      generate: async (req) => {
        expect(req.provider).toBe('bailian')
        expect(req.model).toBe('qwen-vl-max')
        return { text: '画面里一只橘猫踩在键盘上敲出了一串代码，旁边还有一杯冒热气的拿铁。' }
      },
    }

    const tickVision = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 4,
      llm: bailianLlm,
      attachments: { admitPromptContent: async c => c },
      preferredSelection: { provider: 'bailian', model: 'qwen-plus' },
      fetchImpl: mkBiliFetch('BV1FrameVis01', '橘猫写代码实录'),
      resolveHostIps: resolvePublic,
      nowMs: 1_000_000,
      shareToOwner: async () => true,
    })
    expect(tickVision).toMatchObject({ surfed: true, sharedToOwner: true })
    const entryVision = surf.listRecentEntries(10).find(e => e.id === tickVision.entryId)
    expect(entryVision).toMatchObject({
      platform: 'bilibili',
      videoId: 'BV1FrameVis01',
      author: '科学小up',
      url: 'https://www.bilibili.com/video/BV1FrameVis01',
      durationSec: 200,
      watchMode: 'frames_vision',
      framesSampled: 4,
      sharedToOwner: true,
    })
    expect(entryVision?.frameTimestampsSec).toHaveLength(4)
    expect(entryVision?.digest).toContain('橘猫踩在键盘上')
    const viewVision = toSurfItemView(entryVision!)
    expect(viewVision).toMatchObject({
      videoId: 'BV1FrameVis01',
      url: 'https://www.bilibili.com/video/BV1FrameVis01',
      author: '科学小up',
      durationSec: 200,
      watchMode: 'frames_vision',
      framesSampled: 4,
      sharedToOwner: true,
    })
    expect(viewVision.frameTimestampsSec).toHaveLength(4)

    // 2. frameCount = 0 -> skips videoshot completely and logs metadata_only
    fetchedUrls.length = 0
    const tickZero = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 0,
      llm: bailianLlm,
      attachments: { admitPromptContent: async c => c },
      preferredSelection: { provider: 'bailian', model: 'qwen-plus' },
      fetchImpl: mkBiliFetch('BV1MetaOnly02', '零抽帧测试视频'),
      resolveHostIps: resolvePublic,
      nowMs: 1_000_500,
    })
    expect(tickZero.surfed).toBe(true)
    expect(fetchedUrls.some(u => u.includes('/x/player/videoshot'))).toBe(false)
    const entryZero = surf.listRecentEntries(10).find(e => e.id === tickZero.entryId)
    expect(entryZero).toMatchObject({
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
    })

    // 3. No vision model available -> degrades honestly to videoshot_only without calling deepseek-official
    clearVisionRouteCache()
    const textOnlyLlm: DshLlmServiceLike = {
      listProviders: () => [{ id: 'bailian' }],
      listModels: async () => [{ id: 'qwen-plus' }],
      resolveModelInfo: async (provider) => {
        if (provider === 'deepseek-official') throw new Error('Must never probe unconfigured deepseek-official')
        return { inputModalities: ['text'] }
      },
      generate: async () => { throw new Error('Must not call text-only model for vision') },
    }
    const tickShotOnly = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 4,
      llm: textOnlyLlm,
      attachments: { admitPromptContent: async c => c },
      preferredSelection: { provider: 'bailian', model: 'qwen-plus' },
      fetchImpl: mkBiliFetch('BV1ShotOnly03', '纯抽帧降级测试'),
      resolveHostIps: resolvePublic,
      nowMs: 1_001_000,
    })
    expect(tickShotOnly.surfed).toBe(true)
    const entryShotOnly = surf.listRecentEntries(10).find(e => e.id === tickShotOnly.entryId)
    expect(entryShotOnly).toMatchObject({
      watchMode: 'videoshot_only',
      framesSampled: 4,
    })
    expect(entryShotOnly?.frameTimestampsSec).toHaveLength(4)

    raw.close()
  })

  it('migrates legacy companion_surf_log schema cleanly and synthesizes fallback Bilibili URL in toSurfItemView', () => {
    const raw = new DatabaseSync(':memory:')
    raw.exec(`
      CREATE TABLE companion_surf_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL CHECK (platform IN ('bilibili', 'douyin')),
        video_id TEXT NOT NULL,
        title TEXT NOT NULL,
        digest TEXT NOT NULL,
        mood_tag TEXT NOT NULL DEFAULT 'curious',
        attention_level TEXT NOT NULL CHECK (attention_level IN ('L2_IDLE_TRANSITION', 'L3_DEEP_IDLE')),
        tokens_used INTEGER NOT NULL DEFAULT 0,
        simulated_surf INTEGER NOT NULL DEFAULT 1 CHECK (simulated_surf = 1),
        shared_to_owner INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_owner IN (0, 1)),
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO companion_surf_log (platform, video_id, title, digest, mood_tag, attention_level, tokens_used, simulated_surf, shared_to_owner, created_at_ms)
      VALUES ('bilibili', 'BV1LegacyRow1', '老数据视频', '老摘要', 'curious', 'L2_IDLE_TRANSITION', 30, 1, 0, 5000);
    `)
    const surf = new CompanionSurfLedger(raw)
    const entries = surf.listRecentEntries(10)
    expect(entries).toHaveLength(1)
    const view = toSurfItemView(entries[0]!)
    expect(view).toMatchObject({
      videoId: 'BV1LegacyRow1',
      url: 'https://www.bilibili.com/video/BV1LegacyRow1',
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      sharedToOwner: false,
    })
    raw.close()
  })
})

describe('Wave 2: Douyin trending surf & chat_link logging with 60-minute dedup', () => {
  const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']

  it('parses Douyin trending JSON via runDouyinIdleSurfTick + remote.triggerSurfNow({ platform: "douyin" }) and reports honest anti-crawl blocks', async () => {
    const raw = new DatabaseSync(':memory:')
    const surf = new CompanionSurfLedger(raw)

    const okFetch: typeof fetch = async () => jsonResp({
      status_code: 0,
      word_list: [
        { word: '春日樱花延时摄影', hot_value: 9_850_000, sentence_id: 's_1001' },
        { word: '小狗学会开冰箱', hot_value: 6_200_000, aweme_id: '7345678901234567890' },
      ],
    })

    const dy1 = await runDouyinIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: okFetch,
      resolveHostIps: resolvePublic,
      nowMs: 2_000_000,
    })
    expect(dy1).toMatchObject({ surfed: true, reason: 'surfed_trending_douyin' })
    const row1 = surf.listRecentEntries(10).find(e => e.id === dy1.entryId)
    expect(row1).toMatchObject({
      platform: 'douyin',
      title: '春日樱花延时摄影',
      url: `https://www.douyin.com/search/${encodeURIComponent('春日樱花延时摄影')}`,
      watchMode: 'metadata_only',
      framesSampled: 0,
    })

    // Second tick picks next unseen trending item with aweme_id -> /video/<id>
    const dy2 = await runDouyinIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: okFetch,
      resolveHostIps: resolvePublic,
      nowMs: 2_001_000,
    })
    expect(dy2.surfed).toBe(true)
    const row2 = surf.listRecentEntries(10).find(e => e.id === dy2.entryId)
    expect(row2?.url).toBe('https://www.douyin.com/video/7345678901234567890')

    // Anti-crawl / empty word_list returns honest douyin_anticrawl_blocked
    const blockedEmpty = await runDouyinIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: async () => jsonResp({ status_code: 0, word_list: [] }),
      resolveHostIps: resolvePublic,
      nowMs: 2_002_000,
    })
    expect(blockedEmpty).toEqual({ surfed: false, reason: 'douyin_anticrawl_blocked' })

    const blockedHttp = await runDouyinIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: async () => new Response('captcha', { status: 403 }),
      resolveHostIps: resolvePublic,
      nowMs: 2_003_000,
    })
    expect(blockedHttp).toEqual({ surfed: false, reason: 'douyin_anticrawl_blocked' })

    // Remote triggerSurfNow({ platform: 'douyin' }) + validation of invalid platform
    const rtDb = new DatabaseSync(':memory:')
    const rt = createAvenloQqRuntime(
      { avenloCoreDb: rtDb },
      { botQqId: '123456', ownerQqId: '10001', surfEnabled: true },
      { surfFetchImpl: okFetch, surfResolveHostIps: resolvePublic, nowMs: () => 3_000_000 },
    )
    const trigDy = await rt.remote.triggerSurfNow({ platform: 'douyin' })
    expect(trigDy.ok).toBe(true)
    if (trigDy.ok) {
      expect(trigDy.value.surfed).toBe(true)
      expect(trigDy.value.entry?.platform).toBe('douyin')
      expect(trigDy.value.entry?.url).toContain('https://www.douyin.com/')
    }
    const invalidPlat = await rt.remote.triggerSurfNow({ platform: 'youtube' as 'auto' })
    expect(invalidPlat.ok).toBe(false)
    if (!invalidPlat.ok) expect(invalidPlat.code).toBe('VALIDATION_ERROR')

    await rt.dispose()
    rtDb.close()
    raw.close()
  })

  it('logs inbound QQ Douyin chat links with watchMode=chat_link and deduplicates within 60 minutes', async () => {
    const raw = new DatabaseSync(':memory:')
    const surf = new CompanionSurfLedger(raw)
    const stickers = new QqStickerVault(raw)
    const ownerId = asQqUserId('10001')
    const shareUrl = 'https://www.iesdouyin.com/share/video/7123456789'

    vi.spyOn(mediaGuard, 'safeFetchMediaBuffer').mockResolvedValue({
      buffer: Buffer.from(
        '<script>window._ROUTER_DATA = {"loaderData":{"page":{"videoInfoRes":{"item_list":[{"aweme_id":"7123456789","desc":"布偶猫踩奶合集","author":{"nickname":"铲屎官"},"video":{"duration":28000}}]}}}}</script>',
        'utf8',
      ),
      finalUrl: shareUrl,
      contentType: 'text/html',
      hops: 0,
    })

    let nowMs = 5_000_000
    const msg: InboundQqMessage = {
      messageId: 'dy_chat_1',
      senderId: ownerId,
      senderNickname: 'Owner',
      surface: 'qq_dm',
      text: `快看这个超可爱的视频 ${shareUrl}`,
      isMentionBot: true,
      isReplyToBot: false,
      receivedAtMs: nowMs,
      segments: [{ type: 'text', data: { text: `快看这个超可爱的视频 ${shareUrl}` } }],
    }
    const principal = resolveQqTurnPrincipal({ messages: [msg], verifiedOwnerQqId: ownerId })

    const runPreprocess = () => preprocessBatchMedia({
      batch: [msg],
      principal,
      client: null,
      llm: undefined,
      attachments: undefined,
      voiceAsr: undefined,
      stickers,
      surf,
      selection: { provider: 'bailian', model: 'qwen-plus' },
      recentHarvestMs: [],
      harvestedBase64BySha: createBoundedBase64Cache(),
      now: () => nowMs,
      withTimeout: async (_ms, fn) => fn(AbortSignal.timeout(5_000)),
      isCancelled: () => false,
    })

    const r1 = await runPreprocess()
    expect(r1.notes.some(n => n.includes('布偶猫踩奶合集'))).toBe(true)
    const entries1 = surf.listRecentEntries(10)
    expect(entries1).toHaveLength(1)
    expect(entries1[0]).toMatchObject({
      platform: 'douyin',
      videoId: '7123456789',
      author: '铲屎官',
      url: shareUrl,
      durationSec: 28,
      watchMode: 'chat_link',
      framesSampled: 0,
    })

    // Re-sharing within 60 minutes is deduplicated
    nowMs += 15 * 60_000
    await runPreprocess()
    expect(surf.listRecentEntries(10)).toHaveLength(1)

    // Re-sharing after 61 minutes records a fresh entry
    nowMs += 46 * 60_000
    await runPreprocess()
    expect(surf.listRecentEntries(10)).toHaveLength(2)

    raw.close()
  })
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
      surf: new CompanionSurfLedger(pipeDb),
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

  it('logs expected network/offscreen failures in fetchDouyinShareDigest and rethrows programming and abort errors', async () => {
    const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']
    const shareUrl = 'https://www.iesdouyin.com/share/video/7123456789'
    const warnings: string[] = []
    const log = { warn: (msg: string) => { warnings.push(msg) } }

    // 1. Expected network error logs warning and degrades cleanly to offscreenDriver; offscreen error also logs warning and returns null.
    const resNull = await fetchDouyinShareDigest(shareUrl, {
      resolveHostIps: resolvePublic,
      fetchImpl: async () => { throw new Error('ECONNRESET') },
      offscreenDriver: {
        openIsolated: async () => { throw new Error('offscreen window crashed') },
      },
      log,
    })
    expect(resNull).toBeNull()
    expect(warnings.some(w => w.includes('Douyin direct share fetch failed') && w.includes('ECONNRESET'))).toBe(true)
    expect(warnings.some(w => w.includes('Douyin offscreen share fallback failed') && w.includes('offscreen window crashed'))).toBe(true)

    // 2. Programming errors (TypeError, ReferenceError, SyntaxError) and AbortError are ALWAYS rethrown from direct fetch.
    const fatalErrors: readonly Error[] = [
      new TypeError('unexpected undefined property'),
      new ReferenceError('missing symbol'),
      new SyntaxError('broken syntax'),
      new DOMException('request aborted', 'AbortError'),
    ]
    for (const err of fatalErrors) {
      await expect(
        fetchDouyinShareDigest(shareUrl, {
          resolveHostIps: resolvePublic,
          fetchImpl: async () => { throw err },
          offscreenDriver: {
            openIsolated: async () => { throw new Error('must not be reached on fatal/abort error') },
          },
          log,
        }),
      ).rejects.toBe(err)
    }

    // 3. Programming errors and AbortError are also rethrown from offscreenDriver fallback.
    for (const err of fatalErrors) {
      await expect(
        fetchDouyinShareDigest(shareUrl, {
          resolveHostIps: resolvePublic,
          fetchImpl: async () => { throw new Error('HTTP 403') },
          offscreenDriver: {
            openIsolated: async () => { throw err },
          },
          log,
        }),
      ).rejects.toBe(err)
    }
  })
})
