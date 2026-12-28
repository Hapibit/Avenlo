import { describe, expect, it } from 'vitest'
import { QWEN_OMNI_DEFAULT_VOICE, QWEN_OMNI_VOICES } from '../src/aliyun/voices-catalog.js'

describe('Qwen omni voice catalog', () => {
  it('lists the official voices once each and includes the model default', () => {
    expect(QWEN_OMNI_VOICES.length).toBeGreaterThan(50)
    expect(new Set(QWEN_OMNI_VOICES.map(voice => voice.value)).size).toBe(QWEN_OMNI_VOICES.length)
    expect(QWEN_OMNI_VOICES.map(voice => voice.value)).toContain(QWEN_OMNI_DEFAULT_VOICE)
    expect(QWEN_OMNI_VOICES.find(voice => voice.value === 'Tina')?.name).toBe('甜甜')
  })
})
