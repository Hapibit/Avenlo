import { Duplex } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, LlmAttemptId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { WORKER_HANDOFF_PREFACE } from '../src/handoff.ts'
import * as liveVoicePlugin from '../src/index.ts'
import {
  LIVE_INSTRUCTIONS_TEMPLATE,
  VOICE_SESSION_SUMMARY_GUIDANCE,
} from '../src/prompts.ts'
import { AliyunSessionVoiceProvider } from '../src/provider/aliyun-asr-tts.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { ALIYUN_CREDENTIAL_KEY, writeProviderConfig } from '../src/settings.ts'
import {
  sanitizeSpeechSegment,
  selectSessionSpokenAnswer,
  SentenceChunker,
  SpokenStreamExtractor,
} from '../src/text.ts'
import { createTestAgent, provideOwnerAdmission } from './test-doubles.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}

describe('Wave 1 Track 4 voice streaming stability, multi-step tools, and multi-surface coordination', () => {
  it('omits <spoken> guidance from static systemPrompt in text sessions and injects it only via active session-owned pluginState', async () => {
    expect(liveVoicePlugin.inject).toEqual(['agents', 'commands', 'sessions'])
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('调工具中间步禁输 `<spoken>`')
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('<spoken>')

    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-prompt-sec-'))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      await rm(home, { recursive: true, force: true })
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
    await ctx.plugin(PluginState)
    const rootBuilt = createTestAgent('root-voice-s1')
    ctx.provide('agents', {
      list: () => [rootBuilt.agent],
      roots: () => [rootBuilt.agent],
      get: (id: SessionId) => (id === rootBuilt.session.id ? rootBuilt.agent : undefined),
      isOwnedBy: () => false,
    })
    ctx.provide('commands', { register: () => () => {} })
    ctx.provide('sessions', {})
    await ctx.plugin(liveVoicePlugin)

    const rootTarget = assembleContextFor({
      id: SessionId('root-voice-s1'),
      ctx,
      session: Session.create(SessionId('root-voice-s1')),
    } as Agent)
    const beforeAssembly = await ctx.systemPrompt.assemble(rootTarget)
    const beforePrompt = renderPrompt(beforeAssembly)
    expect(beforeAssembly.sections.some(s => s.name === 'avenlo:voice-spoken')).toBe(false)
    expect(beforePrompt).not.toContain('<spoken>')
    expect(renderContextSnapshot(beforeAssembly)).not.toContain('spokenGuidance')

    const subSession = Session.create(SessionId('sub-voice-s1'), [], {
      id: SessionId('sub-voice-s1'),
      version: 4,
      createdAt: 1,
      isSeeded: false,
      origin: 'subagent',
      parentSession: SessionId('root-voice-s1'),
    })
    const subTarget = assembleContextFor({
      id: SessionId('sub-voice-s1'),
      ctx,
      session: subSession,
    } as Agent)
    const subAssembly = await ctx.systemPrompt.assemble(subTarget)
    expect(subAssembly.sections.some(s => s.name === 'avenlo:voice-spoken')).toBe(false)
    expect(renderPrompt(subAssembly)).not.toContain('<spoken>')

    const sessionOwnedProvider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        sessionOwned: true,
        callId: 'spoken-state-call',
        transport: 'aliyun-websocket',
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(
      id => (id === 'root-voice-s1' ? rootBuilt.agent : undefined),
      { aliyun: sessionOwnedProvider, ctx },
    )
    const call = await registry.start({ sessionId: 'root-voice-s1' })
    try {
      const duringAssembly = await ctx.systemPrompt.assemble(rootTarget)
      expect(renderPrompt(duringAssembly)).toBe(beforePrompt)
      const activeContext = renderContextSnapshot(duringAssembly)
      expect(activeContext).toContain('"mode":"session-owned"')
      expect(activeContext).toContain(VOICE_SESSION_SUMMARY_GUIDANCE)
      expect(renderContextSnapshot(await ctx.systemPrompt.assemble(subTarget))).not.toContain('spokenGuidance')
    } finally {
      await call.close()
    }
    const afterAssembly = await ctx.systemPrompt.assemble(rootTarget)
    expect(renderPrompt(afterAssembly)).toBe(beforePrompt)
    expect(renderContextSnapshot(afterAssembly)).not.toContain('spokenGuidance')
  })

  it('reinforces KB spoken basename+page/sheet rules and routes graph selection & screen observation to delegation', () => {
    for (const promptText of [VOICE_SESSION_SUMMARY_GUIDANCE, WORKER_HANDOFF_PREFACE, LIVE_INSTRUCTIONS_TEMPLATE]) {
      expect(promptText).toContain('.avenlo/knowledge/')
      expect(promptText).toContain('sha256')
      expect(promptText).toContain('revisionId')
    }
    expect(VOICE_SESSION_SUMMARY_GUIDANCE).toContain('核心结论+简短文档基名+物理页码或工作表名')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('这个节点')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('右边的图')
    expect(LIVE_INSTRUCTIONS_TEMPLATE).toContain('看看我屏幕')
  })

  it('tolerates <=16 char greeting lead-in and implicitly closes unclosed <spoken> before blank-line Markdown/citations', () => {
    // 1. <= 16 char conversational prefix before <spoken>
    const greeted = new SpokenStreamExtractor()
    expect(greeted.push('好的，查到了：\n')).toEqual({ delta: '', closed: false, matched: false })
    const s1 = greeted.push('<spoken>一线城市住宿标准是每晚六百元。</spoken>\n\n### 详情')
    expect(s1.matched).toBe(true)
    expect(s1.closed).toBe(true)
    expect(s1.delta).toContain('一线城市住宿标准是每晚六百元。')
    expect(s1.delta).not.toContain('好的，查到了')
    expect(s1.delta).not.toContain('详情')

    // > 16 chars without <spoken> enters ignored mode
    const tooLong = new SpokenStreamExtractor()
    expect(tooLong.push('这是一段超过十六个字符的普通无标签回复内容，不应触发流式提取。<spoken>迟到标签</spoken>')).toEqual({
      delta: '',
      closed: false,
      matched: false,
    })

    // 2. Unclosed <spoken> closes immediately on \n\n + heading / fence / table / 来源：
    for (const trailingBlock of [
      '\n\n### 报销细则\n一线城市上限六百元，超标自理。',
      '\n\n```json\n{"limit": 600}\n```',
      '\n\n| 城市 | 标准 |\n| --- | --- |\n| 北京 | 600 |',
      '\n\n来源：差旅制度.pdf 第 12 页。',
    ]) {
      const raw = `好的。\n<spoken>差旅住宿上限为六百元。${trailingBlock}`
      const extractor = new SpokenStreamExtractor()
      let collected = ''
      for (const ch of Array.from(raw)) {
        const step = extractor.push(ch)
        collected += step.delta
      }
      collected += extractor.finish().delta
      expect(collected.trim()).toBe('差旅住宿上限为六百元。')
      expect(selectSessionSpokenAnswer(raw)).toEqual({
        text: '差旅住宿上限为六百元。',
        source: 'label',
      })
    }
  })

  it('separates semicolon clauses from sentence count, protects English abbreviations, and soft-cuts >=24-char first clauses', () => {
    // 1. Semicolons split clauses without marking sentenceEnd=true; English abbreviations do not split
    const chunker = new SentenceChunker(6)
    const chunks = chunker.pushChunks(
      '一线城市六百元；二线城市四百元；支持多种格式（e.g. PDF vs. Word，参见 No. 3 与 i.e. v1. 规范）。第二句补充审批要求。第三句说明生效时间。',
    )
    expect(chunks).toEqual([
      { text: '一线城市六百元；', sentenceEnd: false },
      { text: '二线城市四百元；', sentenceEnd: false },
      { text: '支持多种格式（e.g. PDF vs. Word，参见 No. 3 与 i.e. v1. 规范）。', sentenceEnd: true },
      { text: '第二句补充审批要求。', sentenceEnd: true },
      { text: '第三句说明生效时间。', sentenceEnd: true },
    ])
    expect(chunks.filter(item => item.sentenceEnd)).toHaveLength(3)

    // 2. Soft-cuts first packet at first Chinese `，` or `：` when buffered text >= 24 meaningful chars
    const softChunker = new SentenceChunker(6)
    expect(softChunker.pushChunks('根据差旅手册规定，')).toEqual([])
    const firstSoft = softChunker.pushChunks('一线城市研发与销售人员出差住宿上限统一调整为每晚六百元')
    expect(firstSoft).toEqual([
      { text: '根据差旅手册规定，', sentenceEnd: false },
    ])
    expect(softChunker.flushChunk()).toEqual({
      text: '一线城市研发与销售人员出差住宿上限统一调整为每晚六百元',
      sentenceEnd: true,
    })
  })

  it('sanitizes backticked/bare document paths to readable basenames and strips sha256, UUIDv4, and .original-<uuid>', () => {
    const fakeSha = 'a'.repeat(64)
    const fakeUuid = '11111111-2222-4333-8444-555555555555'
    const raw = `依据 \`.avenlo/knowledge/blobs/2026差旅管理办法.original-${fakeUuid}.pdf\` 第 5 页与 docs/finance/Q3预算汇总.xlsx 及《财务目录/考勤补充细则.docx》（sha256: ${fakeSha}，revisionId: ${fakeUuid}）核实完毕。`
    const cleaned = sanitizeSpeechSegment(raw)
    expect(cleaned).toBe('依据 2026差旅管理办法 第 5 页与 Q3预算汇总 及《考勤补充细则》核实完毕。')
    expect(cleaned).not.toContain('.avenlo')
    expect(cleaned).not.toContain('.pdf')
    expect(cleaned).not.toContain('.xlsx')
    expect(cleaned).not.toContain('.docx')
    expect(cleaned).not.toContain(fakeSha)
    expect(cleaned).not.toContain(fakeUuid)
  })

  it('pre-warms prepareSpeech on <spoken> match, recycles TTS + resets summaryReadyAt on tool-call or empty tag, flushes on stream end, and folds speaking in pluginState', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(item => String(item)).join(' '))
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
    await ctx.plugin(PluginState)
    const writeSpy = vi.fn()
    const origRegister = ctx.pluginState.register.bind(ctx.pluginState)
    vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, opts) => {
      const handle = origRegister(domain, opts)
      return {
        ...handle,
        write(val) {
          writeSpy(val)
          handle.write(val)
        },
      }
    })

    const built = createTestAgent('prewarm-session')
    let providerEvents!: VoiceProviderEvents
    const prepareSpeech = vi.fn((_id: string) => {})
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return {
          kind: 'aliyun',
          callId: 'prewarm-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          prepareSpeech,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }

    const registry = new LiveCallRegistry(id => (id === 'prewarm-session' ? built.agent : undefined), {
      aliyun: provider,
      ctx,
    })
    const call = await registry.start({ sessionId: 'prewarm-session' })
    cleanups.push(() => call.close())
    const audioSocket = Object.assign(
      new Duplex({ read() {}, write(_c, _e, cb) { cb() } }),
      { send: vi.fn<(data: Buffer | string) => void>() },
    )
    await call.attachAudio?.(audioSocket)

    providerEvents.onEvent({ type: 'session.started', session: { id: 'prewarm-call' } })
    providerEvents.onFinalTranscript?.('u-pre-1', '查差旅住宿上限')
    const msg = built.followup.mock.calls[0]?.[0]
    if (!msg) throw new Error('expected followup message')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg, turn: 1 })
    await settle()
    cancelSpeech.mockClear()

    // Step 1: model mistakenly opens `<spoken>我查一下。` then calls a tool -> prewarms, speaks, then aborts & resets summaryReadyAt!
    const att1 = LlmAttemptId('att-step1-tool')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att1, revision: 1, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'chunk', attemptId: att1, revision: 1, index: 0, time: 10, chunk: { type: 'text-delta', index: 0, text: '<spoken>正在查询' } },
    })
    await settle()
    expect(prepareSpeech).toHaveBeenCalledTimes(1)
    expect(speakSegment).not.toHaveBeenCalled()

    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'chunk', attemptId: att1, revision: 1, index: 1, time: 12, chunk: { type: 'text-delta', index: 1, text: '最新差旅规定。' } },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(1)

    // Tool call aborts step 1 speech, calls cancelSpeech(), and clears polluted summaryReadyAt!
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'chunk', attemptId: att1, revision: 1, index: 2, time: 15, chunk: { type: 'block-start', index: 2, blockType: 'tool-call' } },
    })
    await settle()
    expect(cancelSpeech).toHaveBeenCalledTimes(1)

    // Step 2: empty `<spoken>   </spoken>` prewarms on open tag and recycles via cancelSpeech on close!
    prepareSpeech.mockClear()
    speakSegment.mockClear()
    cancelSpeech.mockClear()
    const attEmpty = LlmAttemptId('att-empty-spoken')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: attEmpty, revision: 2, turn: 1, step: 2 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'chunk', attemptId: attEmpty, revision: 2, index: 0, time: 20, chunk: { type: 'text-delta', index: 0, text: '<spoken>   ' } },
    })
    await settle()
    expect(prepareSpeech).toHaveBeenCalledTimes(1)
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'chunk', attemptId: attEmpty, revision: 2, index: 1, time: 21, chunk: { type: 'text-delta', index: 1, text: '</spoken>' } },
    })
    await settle()
    expect(cancelSpeech).toHaveBeenCalledTimes(1)

    // Step 3: final answer has parallel semicolons + unclosed tail without trailing period -> flushed right at stream `end`!
    prepareSpeech.mockClear()
    speakSegment.mockClear()
    finishSpeech.mockClear()
    cancelSpeech.mockClear()
    writeSpy.mockClear()

    const attFinal = LlmAttemptId('att-step3-final')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: attFinal, revision: 3, turn: 1, step: 3 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: attFinal,
        revision: 3,
        index: 0,
        time: 30,
        chunk: { type: 'text-delta', index: 0, text: '<spoken>一线六百元；二线四百元；三线三百元。第二句补充审批。第三句尾句未闭合无句号' },
      },
    })
    await settle()
    // 3 chunks emitted so far (2 semicolon clauses + 1st sentence end + 2nd sentence end = 4 chunks, sentenceCount = 2 < 3)
    expect(speakSegment.mock.calls.map(c => c[0])).toEqual([
      '一线六百元；',
      '二线四百元；',
      '三线三百元。',
      '第二句补充审批。',
    ])
    expect(finishSpeech).not.toHaveBeenCalled()
    // Entering `speaking` folded to `working` and short-circuited via lastDomainJson -> 0 redundant pluginState writes!
    expect(writeSpy).not.toHaveBeenCalled()

    // Stream `end` flushes the 3rd sentence tail BEFORE `turn/end`!
    const finalMsg = createAssistantMessage({
      content: [{ type: 'text', text: '<spoken>一线六百元；二线四百元；三线三百元。第二句补充审批。第三句尾句未闭合无句号' }],
      source: { provider: 'mock', model: 'mock' },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'end',
        attemptId: attFinal,
        revision: 3,
        index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: SessionSeq(10) },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(5)
    expect(speakSegment.mock.calls[4]?.[0]).toBe('第三句尾句未闭合无句号')
    expect(speakSegment.mock.calls[4]?.[2]).toEqual({ finish: true })

    // Record PCM to verify summaryReadyTs came from Step 3 (>= Step 3 start), not polluted Step 1!
    const activeRespId = speakSegment.mock.calls[0]?.[1]
    if (!activeRespId) throw new Error('expected responseId')
    const pcm = Buffer.from(new Int16Array([900, -900, 700, -700]).buffer)
    providerEvents.onAudio?.(pcm, activeRespId)

    // Subsequent `turn/end` is completely idempotent (no duplicate speak or speakSegment)!
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(10),
      time: 40,
      surfaceOp: 'append',
      data: { turn: 1, step: 3, stream: [], message: finalMsg },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(11),
      time: 41,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(5)
    expect(logs.filter(line => line.includes('stage=summary_ready'))).toHaveLength(2)
  })

  it('serializes cross-turn close before creating new TTS stream and coalesces overlapping prepareSpeech + speakSegment on one handshake', async () => {
    const lifecycleEvents: string[] = []
    let releaseClose!: () => void
    const prevCloseGate = new Promise<void>((resolve) => { releaseClose = resolve })
    const tts1 = {
      speak: vi.fn<(text: string) => void>((text) => { lifecycleEvents.push(`tts1.speak:${text}`) }),
      finish: vi.fn(() => { lifecycleEvents.push('tts1.finish') }),
      close: vi.fn(async () => {
        lifecycleEvents.push('tts1.close:start')
        await prevCloseGate
        lifecycleEvents.push('tts1.close:done')
      }),
    }
    const tts2 = {
      speak: vi.fn<(text: string) => void>((text) => { lifecycleEvents.push(`tts2.speak:${text}`) }),
      finish: vi.fn(() => { lifecycleEvents.push('tts2.finish') }),
      close: vi.fn(async () => { lifecycleEvents.push('tts2.close') }),
    }
    const ttsOptionsList: Array<Parameters<typeof import('../src/aliyun/tts.ts').createAliyunTts>[0]> = []
    const createTts = vi.fn<typeof import('../src/aliyun/tts.ts').createAliyunTts>((options) => {
      const idx = ttsOptionsList.length
      ttsOptionsList.push(options)
      lifecycleEvents.push(`tts${idx + 1}.create`)
      queueMicrotask(() => { options.onReady?.() })
      return idx === 0 ? tts1 : tts2
    })

    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'sk-test' }),
      resolveVoice: () => 'longanhuan_v3',
      createTts,
      recognition: {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async () => ({
          kind: 'aliyun',
          callId: 'rec-1',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: vi.fn().mockResolvedValue(undefined),
        }),
      },
    })

    const session = await provider.start(
      { sessionId: 's-prewarm', realtimeSessionId: 'rt-prewarm', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose: vi.fn() },
    )
    await session.connect()

    // Turn 1 opens tts1 and finishes cleanly (simulating prior completed turn before next turn's prewarm).
    await session.speakSegment?.('第一轮问候。', 'resp-turn-1', { finish: true })
    ttsOptionsList[0]?.onFinished?.()
    expect(tts1.speak).toHaveBeenCalledExactlyOnceWith('第一轮问候。')
    expect(tts1.finish).toHaveBeenCalledTimes(1)

    // Turn 2: prepareSpeech overlaps with speakSegment while tts1.close() is still pending.
    // Must wait for tts1.close:done BEFORE creating tts2, and coalesce onto ONE tts2 stream!
    const prewarmPromise = session.prepareSpeech?.('resp-turn-2')
    const speakPromise = session.speakSegment?.('第二轮直发。', 'resp-turn-2', { finish: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(createTts).toHaveBeenCalledTimes(1)

    releaseClose()
    await Promise.all([prewarmPromise, speakPromise])

    expect(createTts).toHaveBeenCalledTimes(2)
    expect(lifecycleEvents.indexOf('tts1.close:done')).toBeLessThan(lifecycleEvents.indexOf('tts2.create'))
    expect(tts2.speak).toHaveBeenCalledExactlyOnceWith('第二轮直发。')
    expect(tts2.finish).toHaveBeenCalledTimes(1)

    await session.close()
    expect(tts2.close).toHaveBeenCalledTimes(1)
  })

  it('coalesces memory-changed and memory-updated with 200ms debounce + equality short-circuit, exposes verifiedAsrTextForMessage, and aborts reminder/drain on silent-changed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-contracts-'))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      await rm(home, { recursive: true, force: true })
    })
    await writeProviderConfig({
      transportMode: 'asr-tts',
      baseUrl: 'https://dashscope.aliyuncs.com',
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    // 1. Contract A: 200ms trailing debounce + lastSentInstructions equality short-circuit across both memory events
    const omniAgent = createTestAgent('omni-debounce-s1')
    let omniEvents!: VoiceProviderEvents
    const sentFrames: unknown[] = []
    let instructionReads = 0
    let currentMemoryText = '初始记忆V1'
    const omniProvider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        omniEvents = events
        return {
          kind: 'aliyun',
          callId: 'omni-call-1',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async (msg) => { sentFrames.push(msg) },
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const omniRegistry = new LiveCallRegistry(
      id => (id === 'omni-debounce-s1' ? omniAgent.agent : undefined),
      {
        aliyun: omniProvider,
        instructions: () => {
          instructionReads += 1
          return `Instructions: ${currentMemoryText}`
        },
      },
    )
    const omniCall = await omniRegistry.start({ sessionId: 'omni-debounce-s1' })
    cleanups.push(() => omniCall.close())
    omniEvents.onEvent({ type: 'session.started', session: { id: 'omni-call-1' } })
    expect(instructionReads).toBe(1)

    // Burst of 4 refreshes within 200ms with unchanged instructions -> 1 build after 200ms, 0 session.update frames!
    void omniRegistry.refreshMemoryInstructions()
    await vi.advanceTimersByTimeAsync(80)
    void omniRegistry.refreshMemoryInstructions()
    await vi.advanceTimersByTimeAsync(80)
    void omniRegistry.refreshMemoryInstructions()
    expect(instructionReads).toBe(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(instructionReads).toBe(2)
    expect(sentFrames).toHaveLength(0)

    // Burst with changed instructions -> coalesced into exactly 1 session.update after 200ms!
    currentMemoryText = '更新后记忆V2'
    const p1 = omniRegistry.refreshMemoryInstructions()
    const p2 = omniRegistry.refreshMemoryInstructions()
    await vi.advanceTimersByTimeAsync(200)
    await Promise.all([p1, p2])
    expect(sentFrames).toEqual([
      { type: 'session.update', session: { instructions: 'Instructions: 更新后记忆V2' } },
    ])

    // 2. Contract B: verifiedAsrTextForMessage tracks real ASR-backed delegations and survives call.close() (P0-4B)
    omniEvents.onEvent({
      type: 'delegation.created',
      item: { type: 'delegation', target: 'client', id: 'unverified-del', content: [{ type: 'input_text', text: '无ASR工具伪造委托' }] },
    })
    const unverifiedMsg = omniAgent.followup.mock.calls[0]?.[0]
    if (!unverifiedMsg) throw new Error('expected unverified delegation msg')
    expect(omniRegistry.verifiedAsrTextForMessage('omni-debounce-s1', String(unverifiedMsg.id))).toBeUndefined()

    omniEvents.onEvent({ type: 'user.speech.started', itemId: 'asr-seg-2' })
    omniEvents.onSpeechStopped?.('asr-seg-2')
    omniEvents.onFinalTranscript?.('asr-seg-2', '帮我把 binary-search.ts 写完')
    const verifiedMsg = omniAgent.followup.mock.calls[1]?.[0]
    if (!verifiedMsg) throw new Error('expected verified ASR delegation msg')
    expect(omniRegistry.verifiedAsrTextForMessage('omni-debounce-s1', String(verifiedMsg.id)))
      .toBe('帮我把 binary-search.ts 写完')
    expect(omniRegistry.verifiedAsrTextForMessage('other-session', String(verifiedMsg.id))).toBeUndefined()

    await omniCall.close()
    expect(omniRegistry.verifiedAsrTextForMessage('omni-debounce-s1', String(verifiedMsg.id)))
      .toBe('帮我把 binary-search.ts 写完')

    // Clearing the disposed session releases its in-memory ASR mappings
    omniRegistry.clearVerifiedAsrForSession('omni-debounce-s1')
    expect(omniRegistry.verifiedAsrTextForMessage('omni-debounce-s1', String(verifiedMsg.id))).toBeUndefined()

    // 3. Contract C: avenlo/silent-changed(true) aborts in-flight avenloReminderSpeech AND clears speechDrainTimer audio!
    const pluginCtx = new Context()
    cleanups.push(() => pluginCtx.fiber.dispose())
    provideOwnerAdmission(pluginCtx)
    let companionSilent = false
    pluginCtx.provide('avenloCompanion', {
      snapshot: () => ({ silent: companionSilent, proactivity: 50 }),
      silent: () => companionSilent,
      proactivity: () => 50,
    })
    pluginCtx.provide('agents', { roots: () => [] })
    pluginCtx.provide('commands', { register: () => () => {} })
    pluginCtx.provide('sessions', {})
    const enteredKeyRead = Promise.withResolvers<undefined>()
    const keyGate = Promise.withResolvers<undefined>()
    pluginCtx.provide('credentials', {
      resolve: async () => undefined,
      readRecord: async (key: string) => {
        if (key === String(ALIYUN_CREDENTIAL_KEY)) {
          enteredKeyRead.resolve(undefined)
          await keyGate.promise
          return { kind: 'api-key', key: 'sk-reminder-test' }
        }
        return undefined
      },
    })
    await pluginCtx.plugin(liveVoicePlugin)

    const reminderPromise = pluginCtx.avenloReminderSpeech.synthesize('喝水提醒短句', new AbortController().signal)
    const reminderRejected = expect(reminderPromise).rejects.toThrow()
    await enteredKeyRead.promise

    // Also test an active call sitting in `speechDrainTimer` (5000ms drain window) receiving silent-changed(true)!
    const drainAgent = createTestAgent('drain-silent-s1')
    let drainEvents!: VoiceProviderEvents
    let capturedDrainResponseId: string | undefined
    const drainProvider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        drainEvents = events
        return {
          kind: 'aliyun',
          callId: 'drain-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speak: async (_text, responseId) => { capturedDrainResponseId = responseId },
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const drainRegistry = new LiveCallRegistry(
      id => (id === 'drain-silent-s1' ? drainAgent.agent : undefined),
      { aliyun: drainProvider, ctx: pluginCtx },
    )
    pluginCtx.on('avenlo/silent-changed', (silent) => {
      drainRegistry.handleSilentChanged(silent)
    }, { global: true })
    const drainCall = await drainRegistry.start({ sessionId: 'drain-silent-s1' })
    cleanups.push(() => drainCall.close())
    const drainUi: LiveUiEvent[] = []
    drainCall.subscribe(e => drainUi.push(e))
    const drainSocket = Object.assign(
      new Duplex({ read() {}, write(_c, _e, cb) { cb() } }),
      { send: vi.fn<(data: Buffer | string) => void>() },
    )
    await drainCall.attachAudio?.(drainSocket)
    drainEvents.onEvent({ type: 'session.started', session: { id: 'drain-call' } })
    drainEvents.onFinalTranscript?.('u-drain', '播报五秒内容')
    const drainMsg = drainAgent.followup.mock.calls[0]?.[0]
    if (!drainMsg) throw new Error('expected drain msg')
    drainAgent.ctx.emit('agent/inbox/claimed', { agent: drainAgent.agent, message: drainMsg, turn: 1 })
    drainAgent.ctx.emit('session/event', drainAgent.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 1,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: '正在播放排空期音频。' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    drainAgent.ctx.emit('session/event', drainAgent.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()
    if (!capturedDrainResponseId) throw new Error('expected capturedDrainResponseId')

    // Provider finishes synthesis with ~5000ms buffered audio -> call sits inside speechDrainTimer!
    drainEvents.onAudio?.(Buffer.alloc(240_000, 1), capturedDrainResponseId)
    drainEvents.onSpeechFinished?.(capturedDrainResponseId)
    expect(drainUi.at(-1)).toEqual({ type: 'phase', phase: 'speaking' })

    drainSocket.send.mockClear()
    companionSilent = true
    pluginCtx.emit('avenlo/silent-changed', true)
    keyGate.resolve(undefined)
    await reminderRejected

    expect(drainSocket.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'clear-audio', acceptNewAudioImmediately: false }),
    )
    expect(drainUi).toContainEqual({ type: 'silent', silent: true })
    expect(drainUi.filter(e => e.type === 'phase').at(-1)).toEqual({ type: 'phase', phase: 'listening' })
  })
})
