import { describe, expect, it } from 'vitest'
import { isLikelySkydiveNoiseTranscript as isNoiseFromController } from '../src/controller.js'
import { isLikelySkydiveNoiseTranscript } from '../src/transcript-filter.js'

describe('isLikelySkydiveNoiseTranscript', () => {
  it('drops ASR non-speech annotations, punctuation artifacts, and hesitation fillers while preserving valid short Skydive commands', () => {
    expect(isNoiseFromController).toBe(isLikelySkydiveNoiseTranscript)

    for (const noise of [
      '',
      '   ',
      '[cough]',
      '<|nospeech|>',
      '【噪音】',
      '（笑声）',
      '(noise)',
      '嗯。',
      'uh um',
      '呃……',
      '。。。',
    ]) {
      expect(isLikelySkydiveNoiseTranscript(noise), noise).toBe(true)
    }

    for (const valid of ['停', '好', '等一下', '打开记事本', '往下滑', 'stop']) {
      expect(isLikelySkydiveNoiseTranscript(valid), valid).toBe(false)
    }
  })
})
