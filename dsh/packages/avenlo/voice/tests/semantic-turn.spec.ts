import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceInputBuffer } from '../src/controller-helpers.js'
import {
  classifyLocalVoiceCapabilities,
  classifyLocalVoiceModels,
  discoverLocalVoiceEndpoints,
  LOCAL_VOICE_ONNX_PRESETS,
  type LocalVoiceDiscoveryFetch,
} from '../src/local-voice-discovery.js'
import { evaluateSemanticTurnEnd, isLikelyDanglingVoiceFragment } from '../src/semantic-turn.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('semantic end-of-turn scorer', () => {
  it('extends settle grace window on incomplete Chinese and English clauses or open delimiters', () => {
    const incompleteZhCases = [
      '我本来打算今天部署但是',
      '帮我看一下报错而且',
      '先拉取代码然后',
      '这个测试挂了因为',
      '如果配置没问题的话就是',
      '帮我查一下，',
      '我想关于',
      '帮我打开「设置',
      '请检查（日志',
      '打开（设置。',
      '请检查日志）',
      '检查【日志）',
      '我先想想……',
    ]
    for (const sample of incompleteZhCases) {
      const result = evaluateSemanticTurnEnd(sample, { baseSettleMs: 300, maxContinuationMs: 3_000 })
      expect(result.decision, sample).toBe('incomplete')
      expect(result.recommendedSettleMs, sample).toBeGreaterThan(300)
      expect(result.recommendedSettleMs, sample).toBeLessThanOrEqual(3_000)
    }

    const incompleteEnCases = [
      'I wanted to deploy the build and',
      'Open the terminal but',
      'The check failed because',
      'Restart the server so',
      'Show me the file that',
      'Check "config',
      'run(test',
      'check config)',
      'It worked even though',
    ]
    for (const sample of incompleteEnCases) {
      const result = evaluateSemanticTurnEnd(sample, { baseSettleMs: 300, maxContinuationMs: 3_000 })
      expect(result.decision, sample).toBe('incomplete')
      expect(result.recommendedSettleMs, sample).toBeGreaterThan(300)
      expect(result.recommendedSettleMs, sample).toBeLessThanOrEqual(3_000)
    }
  })

  it('detects mid-thought hesitation fillers in Chinese and English', () => {
    const hesitationCases = [
      '嗯',
      '嗯...',
      '那个',
      '呃',
      '就是说',
      '帮我打开那个',
      'um',
      'uh...',
      'I want to check um',
      'let me see',
    ]
    for (const sample of hesitationCases) {
      const result = evaluateSemanticTurnEnd(sample, { baseSettleMs: 300, maxContinuationMs: 3_000 })
      expect(result.decision, sample).toBe('hesitation')
      expect(result.recommendedSettleMs, sample).toBeGreaterThanOrEqual(1_650)
      expect(result.recommendedSettleMs, sample).toBeLessThanOrEqual(3_000)
    }
  })

  it('tightens settle latency on crisp completed utterances and avoids false incomplete positives', () => {
    const completeCases = [
      '今天天气真好。',
      'What time is it?',
      'Open the terminal.',
      '帮我看一下测试结果',
      'Run the unit tests',
      '好的',
      '是的',
      'I think so',
      'What are you looking for',
      '查一下目的地',
      "don't stop",
      '测试终于通过。',
      '测试终于通过',
      'It worked though.',
      'It worked though',
      'What does it look like?',
      'What does it look like',
      '1）先运行测试。',
      '1）先运行测试',
      '1) run the unit tests.',
      'Please check (a) first.',
    ]
    for (const sample of completeCases) {
      const result = evaluateSemanticTurnEnd(sample, { baseSettleMs: 300, maxContinuationMs: 3_000 })
      expect(result.decision, sample).toBe('complete')
      expect(result.recommendedSettleMs, sample).toBeLessThan(300)
      expect(result.recommendedSettleMs, sample).toBeGreaterThanOrEqual(150)
    }
  })

  it('wires adaptive semantic settle into VoiceInputBuffer without interrupting mid-thought clauses', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const committed: string[] = []
    const buffer = new VoiceInputBuffer({
      t0: 10_000,
      turnContinuationMs: 3_000,
      isTerminated: () => false,
      getSpeechStoppedAt: () => 9_900,
      onCommit: (pending) => {
        if (pending.final !== undefined) committed.push(pending.final.text)
      },
    })

    // 1. Trailing conjunction '但是' extends settle beyond 300ms so user is not interrupted mid-thought.
    buffer.pending = { final: { id: 'u-1', text: '我本来想改一下配置但是', observedAt: Date.now() } }
    buffer.settle(300)
    expect(buffer.lastSemanticEvaluation?.decision).toBe('incomplete')

    await vi.advanceTimersByTimeAsync(600)
    expect(committed).toEqual([])

    // 2. Completing the sentence tightens settle latency below 300ms.
    buffer.pending = { final: { id: 'u-1', text: '我本来想改一下配置但是还是先跑测试吧。', observedAt: Date.now() } }
    buffer.settle(300)
    expect(buffer.lastSemanticEvaluation?.decision).toBe('complete')
    const tightenedDelay = buffer.lastSemanticEvaluation?.recommendedSettleMs ?? 300
    expect(tightenedDelay).toBeLessThan(300)

    await vi.advanceTimersByTimeAsync(tightenedDelay)
    expect(committed).toEqual(['我本来想改一下配置但是还是先跑测试吧。'])

    // 3. Pure hesitation filler holds past 300ms until grace expires.
    buffer.pending = { final: { id: 'u-2', text: '那个...', observedAt: Date.now() } }
    buffer.settle(300)
    expect(buffer.lastSemanticEvaluation?.decision).toBe('hesitation')
    await vi.advanceTimersByTimeAsync(400)
    expect(committed).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_300)
    expect(committed).toEqual(['我本来想改一下配置但是还是先跑测试吧。', '那个...'])
  })

  it('holds lone incomplete lead fragments even with auto-appended period and merges continuations', async () => {
    for (const frag of ['我。', '你。', '然后。', '帮我。', '我要。']) {
      expect(isLikelyDanglingVoiceFragment(frag), frag).toBe(true)
      const evalRes = evaluateSemanticTurnEnd(frag, { baseSettleMs: 60, maxContinuationMs: 3_000 })
      expect(evalRes.decision, frag).toBe('incomplete')
      expect(evalRes.reason, frag).toBe('dangling-fragment')
      expect(evalRes.recommendedSettleMs, frag).toBe(650)
    }
    expect(isLikelyDanglingVoiceFragment('打开设置然后')).toBe(false)
    expect(evaluateSemanticTurnEnd('打开设置然后', { baseSettleMs: 60, maxContinuationMs: 3_000 }).recommendedSettleMs)
      .toBeLessThanOrEqual(60)
    for (const crisp of ['打开浏览器。', '往下滑到最下面。', '上。', '保存当前文件。']) {
      expect(isLikelyDanglingVoiceFragment(crisp), crisp).toBe(false)
      const evalRes = evaluateSemanticTurnEnd(crisp, { baseSettleMs: 60, maxContinuationMs: 3_000 })
      expect(evalRes.decision, crisp).toBe('complete')
      expect(evalRes.recommendedSettleMs, crisp).toBeLessThanOrEqual(60)
    }

    vi.useFakeTimers()
    vi.setSystemTime(20_000)
    const committed: string[] = []
    const buffer = new VoiceInputBuffer({
      t0: 20_000,
      turnContinuationMs: 3_000,
      isTerminated: () => false,
      getSpeechStoppedAt: () => 19_900,
      onCommit: (pending) => {
        if (pending.final !== undefined) committed.push(pending.final.text)
      },
    })
    buffer.pending = { final: { id: 's-1', text: '帮我。', observedAt: Date.now() } }
    buffer.settle(60, true)
    await vi.advanceTimersByTimeAsync(300)
    expect(committed).toEqual([])
    buffer.pending = { final: { id: 's-1', latestId: 's-2', text: '帮我。打开系统设置。', observedAt: Date.now() } }
    buffer.settle(60, false)
    await vi.advanceTimersByTimeAsync(70)
    expect(committed).toEqual(['帮我。打开系统设置。'])
  })

  it('recognizes Kokoro-FastAPI, Sherpa-ONNX, and SenseVoice local endpoints with capability tags', async () => {
    expect(LOCAL_VOICE_ONNX_PRESETS.map(p => ({ url: p.baseUrl, tags: p.capabilityTags }))).toEqual([
      { url: 'http://127.0.0.1:8880/v1', tags: ['natural-local-tts'] },
      { url: 'http://127.0.0.1:8000/v1', tags: ['fast-local-asr', 'natural-local-tts'] },
      { url: 'http://127.0.0.1:8080/v1', tags: ['fast-local-asr', 'natural-local-tts'] },
      { url: 'http://127.0.0.1:5050/v1', tags: ['natural-local-tts'] },
    ])

    const sherpaMix = classifyLocalVoiceModels([
      'sherpa-onnx-streaming-zipformer-bilingual-zh-en',
      'FunAudioLLM/SenseVoiceSmall',
      'sherpa-onnx-vits-zh-aishell3',
      'kokoro-v1.0',
    ])
    expect(sherpaMix.asrModels).toEqual([
      'FunAudioLLM/SenseVoiceSmall',
      'sherpa-onnx-streaming-zipformer-bilingual-zh-en',
    ])
    expect(sherpaMix.ttsModels).toEqual([
      'kokoro-v1.0',
      'sherpa-onnx-vits-zh-aishell3',
    ])
    expect(classifyLocalVoiceCapabilities(sherpaMix)).toEqual(['fast-local-asr', 'natural-local-tts'])

    const mockFetch: LocalVoiceDiscoveryFetch = async (url) => {
      if (url === 'http://127.0.0.1:8880/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'kokoro' }] }), { status: 200 })
      }
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'FunAudioLLM/SenseVoiceSmall' }] }), { status: 200 })
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return new Response(JSON.stringify({
          data: [{ id: 'sherpa-onnx-streaming-zipformer-zh' }, { id: 'sherpa-onnx-matcha-tts-zh' }],
        }), { status: 200 })
      }
      throw new Error('ECONNREFUSED')
    }

    const discovered = await discoverLocalVoiceEndpoints({
      targets: LOCAL_VOICE_ONNX_PRESETS,
      fetch: mockFetch,
    })
    expect(discovered.candidates).toEqual([
      {
        baseUrl: 'http://127.0.0.1:8880/v1',
        label: 'Kokoro-FastAPI',
        asrModels: [],
        ttsModels: ['kokoro'],
        recommendedTtsModel: 'kokoro',
        capabilityTags: ['natural-local-tts'],
      },
      {
        baseUrl: 'http://127.0.0.1:8000/v1',
        label: 'Speaches / Sherpa-ONNX / SenseVoice',
        asrModels: ['FunAudioLLM/SenseVoiceSmall'],
        ttsModels: [],
        recommendedAsrModel: 'FunAudioLLM/SenseVoiceSmall',
        capabilityTags: ['fast-local-asr'],
      },
      {
        baseUrl: 'http://127.0.0.1:8080/v1',
        label: 'Sherpa-ONNX / LocalAI / whisper.cpp',
        asrModels: ['sherpa-onnx-streaming-zipformer-zh'],
        ttsModels: ['sherpa-onnx-matcha-tts-zh'],
        recommendedAsrModel: 'sherpa-onnx-streaming-zipformer-zh',
        recommendedTtsModel: 'sherpa-onnx-matcha-tts-zh',
        capabilityTags: ['fast-local-asr', 'natural-local-tts'],
      },
    ])
  })
})
