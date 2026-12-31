import { describe, expect, it, vi } from 'vitest'
import {
  buildFeynmanFollowupPrompt,
  createStudyVoiceBridge,
  formatSpokenStudyQuestion,
  type StudyVoicePromptItem,
} from '../src/study-feynman-bridge.ts'

function hasBrokenSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('study-feynman-bridge (voice Feynman micro-review)', () => {
  it('formats concise spoken Chinese Feynman prompts <= 120 chars and scrubs secrets, Markdown, JSON, and IDs', () => {
    const cleanPrompt = formatSpokenStudyQuestion({
      id: 'mem_study_998877',
      topic: '贝叶斯定理',
      text: '先验概率与似然函数的区别',
      urgency: 0.9,
    })
    expect(cleanPrompt).toContain('贝叶斯定理')
    expect(cleanPrompt.length).toBeLessThanOrEqual(120)
    expect(cleanPrompt).not.toContain('mem_study_998877')

    const dirtyItem: StudyVoicePromptItem = {
      id: 'card-abc12345',
      topic: '**OAuth2** `refresh` ghp_abcdefghijklmnopqrstuvwxyz123456 https://secret.example/x 🚀',
      text: '{"id":"card-abc12345","score":3} Bearer supersecretvalue123 解释令牌轮换',
      errorTag: 'api_key=sk-1234567890abcdef 状态混淆',
    }
    const scrubbed = formatSpokenStudyQuestion(dirtyItem)
    expect(scrubbed.length).toBeLessThanOrEqual(120)
    expect(scrubbed).toContain('OAuth2')
    expect(scrubbed).not.toMatch(/ghp_|sk-|Bearer|api_key|https?:\/\/|\*\*|card-abc12345|\{"id"/iu)

    const allSecret = formatSpokenStudyQuestion({
      id: 'study-secret-only',
      topic: 'github_pat_abcdefghijklmnopqrstuvwxyz123456',
      text: 'sk-1234567890abcdef123456',
    })
    expect(allSecret.length).toBeGreaterThan(0)
    expect(allSecret.length).toBeLessThanOrEqual(120)
    expect(allSecret).not.toMatch(/github_pat_|sk-|study-secret-only/iu)

    const longWithEmoji = formatSpokenStudyQuestion({
      id: 'mem_emoji_01',
      topic: `${'概率分布与条件期望'.repeat(6)}🎯`,
      text: `${'说明后验更新与归一化常数的作用'.repeat(6)}🧠`,
    })
    expect(longWithEmoji.length).toBeLessThanOrEqual(120)
    expect(hasBrokenSurrogate(longWithEmoji)).toBe(false)

    const nestedPayload = '{"a":{"b":1},"password":"myPassword123","api_key":"sk_realSecret9999"}'
    const nestedPrompt = formatSpokenStudyQuestion({
      id: 'study-nested-secret',
      topic: nestedPayload,
      text: nestedPayload,
    })
    expect(nestedPrompt).not.toContain('myPassword123')
    expect(nestedPrompt).not.toContain('sk_realSecret9999')
    expect(nestedPrompt).not.toContain('"password"')
  })

  it('scrubs nested JSON and quoted-key secrets returned by voice ASR', async () => {
    const nestedPayload = '{"a":{"b":1},"password":"myPassword123","api_key":"sk_realSecret9999"}'
    const bridge = createStudyVoiceBridge({
      voiceAsr: { transcribe: async () => nestedPayload },
    })
    const asrRes = await bridge.transcribeFeynmanUtterance(Buffer.alloc(3_200), new AbortController().signal, nestedPayload)
    expect(asrRes.ok).toBe(false)
    expect(asrRes.text).toBe('')
  })

  it('builds active-recall Feynman follow-up prompts enforcing honesty and avenlo_memory_study_review', () => {
    const prompt = buildFeynmanFollowupPrompt(
      '快速排序',
      '每次选一个基准把数组分成左右两边，平均复杂度是 O(n log n)，顺便 Bearer secretToken999',
    )
    expect(prompt).toContain('快速排序')
    expect(prompt).toContain('平均复杂度是 O(n log n)')
    expect(prompt).toContain('avenlo_memory_study_review')
    expect(prompt).toMatch(/严禁迎合|不迎合/u)
    expect(prompt).not.toContain('secretToken999')
  })

  it('suppresses speakStudyQuestion during active realtime calls or silence and synthesizes 24k PCM when idle', async () => {
    const synthesize = vi.fn(async (_text: string, _signal: AbortSignal) => Buffer.from([1, 2, 3, 4]))
    let activeCall = true
    let silent = false
    const bridge = createStudyVoiceBridge({
      voicePresence: { hasActiveCall: () => activeCall },
      reminderSpeech: { synthesize },
      isSilent: () => silent,
    })
    const item: StudyVoicePromptItem = {
      id: 'study-1',
      topic: '动态规划状态转移',
      text: '重叠子问题与最优子结构',
    }

    const blockedByCall = await bridge.speakStudyQuestion(item, new AbortController().signal)
    expect(blockedByCall).toEqual({ spoken: false, reason: 'active-voice-call' })
    expect(synthesize).not.toHaveBeenCalled()

    activeCall = false
    silent = true
    const blockedBySilent = await bridge.speakStudyQuestion(item, new AbortController().signal)
    expect(blockedBySilent).toEqual({ spoken: false, reason: 'companion-silent' })
    expect(synthesize).not.toHaveBeenCalled()

    silent = false
    const ok = await bridge.speakStudyQuestion(item, new AbortController().signal)
    expect(ok.spoken).toBe(true)
    if (ok.spoken) {
      expect(ok.pcm24k).toEqual(Buffer.from([1, 2, 3, 4]))
      expect(ok.prompt).toContain('动态规划状态转移')
      expect(ok.prompt.length).toBeLessThanOrEqual(120)
    }
    expect(synthesize).toHaveBeenCalledTimes(1)
  })

  it('delegates single-utterance 16k PCM transcription to avenloVoiceAsr without live call and guards active call/unavailable states', async () => {
    const transcribe = vi.fn(async (_pcm: Buffer, _signal: AbortSignal) => '贝叶斯就是用新证据更新先验概率')
    let activeCall = true
    const bridge = createStudyVoiceBridge({
      voicePresence: { hasActiveCall: () => activeCall },
      voiceAsr: { transcribe },
    })
    const pcm16k = Buffer.alloc(3_200)

    const duringCall = await bridge.transcribeFeynmanUtterance(pcm16k, new AbortController().signal, '贝叶斯定理')
    expect(duringCall).toEqual({ ok: false, reason: 'active-voice-call', text: '', followupPrompt: '' })
    expect(transcribe).not.toHaveBeenCalled()

    activeCall = false
    const invalidAudio = await bridge.transcribeFeynmanUtterance(Buffer.from([1, 2, 3]), new AbortController().signal)
    expect(invalidAudio).toEqual({ ok: false, reason: 'invalid-audio', text: '', followupPrompt: '' })

    const success = await bridge.transcribeFeynmanUtterance(pcm16k, new AbortController().signal, {
      topic: '贝叶斯定理',
    })
    expect(success.ok).toBe(true)
    if (success.ok) {
      expect(success.text).toBe('贝叶斯就是用新证据更新先验概率')
      expect(success.followupPrompt).toContain('贝叶斯定理')
      expect(success.followupPrompt).toContain('贝叶斯就是用新证据更新先验概率')
      expect(success.followupPrompt).toContain('avenlo_memory_study_review')
    }
    expect(transcribe).toHaveBeenCalledTimes(1)

    const noAsrBridge = createStudyVoiceBridge({
      voicePresence: { hasActiveCall: () => false },
    })
    const unavailable = await noAsrBridge.transcribeFeynmanUtterance(pcm16k, new AbortController().signal)
    expect(unavailable).toEqual({ ok: false, reason: 'asr-unavailable', text: '', followupPrompt: '' })
  })

  it('aborts playback cleanly if silent mode or an active call activates during synthesis', async () => {
    const item: StudyVoicePromptItem = {
      id: 'study-race-1',
      topic: '事件循环',
      text: '微任务与宏任务调度顺序',
    }
    let activeCall = false
    let silent = false
    const bridge = createStudyVoiceBridge({
      voicePresence: { hasActiveCall: () => activeCall },
      isSilent: () => silent,
      reminderSpeech: {
        synthesize: async () => {
          silent = true
          return Buffer.from([1, 2, 3, 4])
        },
      },
    })
    const flippedSilent = await bridge.speakStudyQuestion(item, new AbortController().signal)
    expect(flippedSilent.spoken).toBe(false)
    if (!flippedSilent.spoken) expect(flippedSilent.reason).toBe('companion-silent')

    silent = false
    const callBridge = createStudyVoiceBridge({
      voicePresence: { hasActiveCall: () => activeCall },
      isSilent: () => silent,
      reminderSpeech: {
        synthesize: async () => {
          activeCall = true
          return Buffer.from([5, 6, 7, 8])
        },
      },
    })
    const flippedCall = await callBridge.speakStudyQuestion(item, new AbortController().signal)
    expect(flippedCall.spoken).toBe(false)
    if (!flippedCall.spoken) expect(flippedCall.reason).toBe('active-voice-call')
  })
})
