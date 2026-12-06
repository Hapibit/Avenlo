import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  createPetSpeechSfxPlayer,
  planSpeechSyllables,
  shouldPlaySpeechSfxForText,
} from '../src/client/pet-speech-sfx.ts'
import type { PetSpeechAudioContext, PetSpeechSfxContext, PetSpeechVoiceProfile } from '../src/client/pet-speech-sfx.ts'

interface MockOscillator {
  type: OscillatorType
  frequency: {
    setValueAtTime: Mock<(value: number, startTime: number) => void>
    exponentialRampToValueAtTime: Mock<(value: number, endTime: number) => void>
  }
  connect: Mock<(destination: unknown) => void>
  disconnect: Mock<() => void>
  start: Mock<(when?: number) => void>
  stop: Mock<(when?: number) => void>
}

interface MockGainNode {
  gain: {
    value: number
    setValueAtTime: Mock<(value: number, startTime: number) => void>
    linearRampToValueAtTime: Mock<(value: number, endTime: number) => void>
    exponentialRampToValueAtTime: Mock<(value: number, endTime: number) => void>
    cancelScheduledValues: Mock<(cancelTime: number) => void>
  }
  connect: Mock<(destination: unknown) => void>
  disconnect: Mock<() => void>
}

interface MockFilterNode {
  type: BiquadFilterType
  frequency: { setValueAtTime: Mock<(value: number, startTime: number) => void> }
  Q: { setValueAtTime: Mock<(value: number, startTime: number) => void> }
  connect: Mock<(destination: unknown) => void>
  disconnect: Mock<() => void>
}

function createFakeAudioContext(options?: {
  state?: AudioContextState
  withFilter?: boolean
}) {
  let state: AudioContextState = options?.state ?? 'running'
  const oscillators: MockOscillator[] = []
  const gains: MockGainNode[] = []
  const filters: MockFilterNode[] = []
  const resume = vi.fn(async () => { state = 'running' })

  const ctx: PetSpeechAudioContext & {
    setState: (next: AudioContextState) => void
    resume: ReturnType<typeof vi.fn>
  } = {
    get state() { return state },
    setState(next: AudioContextState) { state = next },
    currentTime: 1.5,
    destination: { kind: 'destination' },
    resume,
    createGain(): MockGainNode {
      const node: MockGainNode = {
        gain: {
          value: 1,
          setValueAtTime: vi.fn((val: number) => { node.gain.value = val }),
          linearRampToValueAtTime: vi.fn((val: number) => { node.gain.value = val }),
          exponentialRampToValueAtTime: vi.fn((val: number) => { node.gain.value = val }),
          cancelScheduledValues: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      gains.push(node)
      return node
    },
    createOscillator(): MockOscillator {
      const node: MockOscillator = {
        type: 'sine',
        frequency: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }
      oscillators.push(node)
      return node
    },
    ...(options?.withFilter === false ? {} : {
      createBiquadFilter(): MockFilterNode {
        const node: MockFilterNode = {
          type: 'lowpass',
          frequency: { setValueAtTime: vi.fn() },
          Q: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }
        filters.push(node)
        return node
      },
    }),
  }

  return { ctx, oscillators, gains, filters, resume }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('pet-speech-sfx', () => {
  it('filters blank strings, pure punctuation/emoji, and system status notices', () => {
    expect(shouldPlaySpeechSfxForText('')).toBe(false)
    expect(shouldPlaySpeechSfxForText('   \t\n ')).toBe(false)
    expect(shouldPlaySpeechSfxForText('……！？，。~')).toBe(false)
    expect(shouldPlaySpeechSfxForText('✨🐟🎵')).toBe(false)
    expect(shouldPlaySpeechSfxForText('正在想…')).toBe(false)
    expect(shouldPlaySpeechSfxForText('等待连接…')).toBe(false)
    expect(shouldPlaySpeechSfxForText('等待所属会话连接桌宠。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('正在准备形象。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('形象素材准备失败，已保留原形象。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('桌宠连接暂不可用。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('无法识别桌宠消息。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('当前形象尚未就绪。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('已入睡。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('正在发送…')).toBe(false)
    expect(shouldPlaySpeechSfxForText('已发送到对话。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('通话中')).toBe(false)
    expect(shouldPlaySpeechSfxForText('通话已结束。')).toBe(false)
    expect(shouldPlaySpeechSfxForText('通话失败：网络异常')).toBe(false)
    expect(shouldPlaySpeechSfxForText('动作未执行：busy')).toBe(false)
    expect(shouldPlaySpeechSfxForText('正在按住对讲，松开即发送…')).toBe(false)

    expect(shouldPlaySpeechSfxForText('早安呀！')).toBe(true)
    expect(shouldPlaySpeechSfxForText('Hello friend!')).toBe(true)
    expect(shouldPlaySpeechSfxForText('休息一下吧~')).toBe(true)
  })

  it('skips punctuation/spaces, starts first syllable immediately, shapes punctuation prosody, and decays long sentences', () => {
    const commaPlan = planSpeechSyllables('你好，世界')
    expect(commaPlan.syllables).toHaveLength(4)
    expect(commaPlan.syllables[0]!.delayMs).toBe(0)
    expect(commaPlan.syllables.map(s => s.char)).toEqual(['你', '好', '世', '界'])
    const gapBeforeComma = commaPlan.syllables[1]!.delayMs - commaPlan.syllables[0]!.delayMs
    const gapAcrossComma = commaPlan.syllables[2]!.delayMs - commaPlan.syllables[1]!.delayMs
    expect(gapAcrossComma).toBeGreaterThan(gapBeforeComma + 50)

    const questionPlan = planSpeechSyllables('真的吗？')
    const lastQ = questionPlan.syllables[questionPlan.syllables.length - 1]!
    expect(lastQ.endHz).toBeGreaterThan(lastQ.startHz)

    const periodPlan = planSpeechSyllables('真的呀。')
    const lastP = periodPlan.syllables[periodPlan.syllables.length - 1]!
    expect(lastP.endHz).toBeLessThan(lastP.startHz)

    const tildePlan = planSpeechSyllables('好的呀~')
    const plainPlan = planSpeechSyllables('好的呀')
    expect(tildePlan.syllables[2]!.durationMs).toBeGreaterThan(plainPlan.syllables[2]!.durationMs)

    const longPlan = planSpeechSyllables('今天天气真不错呀我们一起把剩下的小任务慢慢做完然后去吃好吃的吧')
    expect(longPlan.syllables.length).toBeLessThanOrEqual(9)
    expect(longPlan.syllables[longPlan.syllables.length - 1]!.gain)
      .toBeLessThan(longPlan.syllables[0]!.gain)
  })

  it('modulates pitch, pace, and gain according to mood, chatAffect, affectPhase, and sleepiness', () => {
    const happy = planSpeechSyllables('太开心啦', { chatAffect: 'happy', valence: 0.9, energy: 0.85 })
    const sleepy = planSpeechSyllables('太开心啦', { sleepiness: 0.85, resting: 'nap' })
    const tsundere = planSpeechSyllables('哼才不是呢', { chatAffect: 'tsundere' })
    const shy = planSpeechSyllables('有点不好意思', { chatAffect: 'shy' })
    const curious = planSpeechSyllables('这是什么呀', { chatAffect: 'curious' })
    const sulking = planSpeechSyllables('不理你了', { affectPhase: 'sulking' })
    const groggy = planSpeechSyllables('唔好困', { affectPhase: 'groggy' })

    expect(happy.baseHz).toBeGreaterThan(sleepy.baseHz + 80)
    expect(happy.syllables[0]!.gain).toBeGreaterThan(sleepy.syllables[0]!.gain)
    const happyStep = happy.syllables[1]!.delayMs - happy.syllables[0]!.delayMs
    const sleepyStep = sleepy.syllables[1]!.delayMs - sleepy.syllables[0]!.delayMs
    expect(sleepyStep).toBeGreaterThan(happyStep)

    expect(tsundere.baseHz).toBe(432)
    expect(shy.baseHz).toBe(486)
    expect(shy.syllables[0]!.gain).toBeLessThan(curious.syllables[0]!.gain)
    expect(curious.baseHz).toBe(492)
    expect(sulking.baseHz).toBe(404)
    expect(groggy.baseHz).toBe(372)
  })

  it('uses warm triangle + sine harmonics with lowpass filter and click-free envelopes, and degrades when filter is unavailable', () => {
    vi.useFakeTimers()
    const fake = createFakeAudioContext({ state: 'running', withFilter: true })
    const player = createPetSpeechSfxPlayer({
      getAudioContext: () => fake.ctx,
      canPlay: () => true,
    })

    expect(player.play('你好呀！')).toBe(true)
    expect(player.isPlaying()).toBe(true)
    expect(fake.filters).toHaveLength(1)
    expect(fake.filters[0]!.type).toBe('lowpass')
    expect(fake.oscillators.length).toBe(6) // 3 syllables * (fundamental + harmonic)
    expect(fake.oscillators.every(o => o.type === 'triangle' || o.type === 'sine')).toBe(true)
    // Verify smooth attack & exponential release envelopes on syllable gains (index 0 is masterGain)
    const firstSylGain = fake.gains[1]!
    expect(firstSylGain.gain.setValueAtTime).toHaveBeenCalledWith(0.0001, expect.any(Number))
    expect(firstSylGain.gain.linearRampToValueAtTime).toHaveBeenCalled()
    expect(firstSylGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, expect.any(Number))

    // Auto cleanup disconnects nodes after playback completes
    vi.advanceTimersByTime(1000)
    expect(player.isPlaying()).toBe(false)
    expect(fake.gains[0]!.disconnect).toHaveBeenCalled()

    // Fallback without createBiquadFilter
    const noFilterFake = createFakeAudioContext({ state: 'running', withFilter: false })
    const fallbackPlayer = createPetSpeechSfxPlayer({
      getAudioContext: () => noFilterFake.ctx,
      canPlay: () => true,
    })
    expect(fallbackPlayer.play('嗨呀')).toBe(true)
    expect(noFilterFake.oscillators.length).toBe(4)
    fallbackPlayer.dispose()
  })

  it('never resumes a suspended AudioContext and respects mute/dedupe/interruption fade-out', () => {
    vi.useFakeTimers()
    let nowMs = 1000
    let allowed = true
    const fake = createFakeAudioContext({ state: 'suspended' })
    const player = createPetSpeechSfxPlayer({
      getAudioContext: () => fake.ctx,
      canPlay: () => allowed,
      now: () => nowMs,
    })

    // Suspended context -> silent no-op, never calls resume()
    expect(player.play('你好')).toBe(false)
    expect(fake.resume).not.toHaveBeenCalled()
    expect(fake.oscillators).toHaveLength(0)

    // Unlock context
    fake.ctx.setState('running')
    expect(player.play('你好')).toBe(true)
    const firstMasterGain = fake.gains[0]!
    const oscCountAfterFirst = fake.oscillators.length

    // Same text within dedupe window is ignored
    nowMs += 120
    expect(player.play('你好')).toBe(false)
    expect(fake.oscillators).toHaveLength(oscCountAfterFirst)

    // New bubble interrupts previous playback with smooth linear fade-out
    nowMs += 50
    expect(player.play('换一句说！')).toBe(true)
    expect(firstMasterGain.gain.cancelScheduledValues).toHaveBeenCalled()
    expect(firstMasterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.0001, expect.any(Number))
    vi.advanceTimersByTime(50)
    expect(firstMasterGain.disconnect).toHaveBeenCalled()

    // Mute/TTS barge-in stops active playback smoothly
    const secondMasterGain = fake.gains.find(
      g => g !== firstMasterGain && g.connect.mock.calls.some(call => call[0] === fake.ctx.destination),
    )
    expect(secondMasterGain).toBeDefined()
    if (secondMasterGain === undefined) return
    allowed = false
    expect(player.play('被静音挡住')).toBe(false)
    expect(secondMasterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.0001, expect.any(Number))
    vi.advanceTimersByTime(50)
    expect(player.isPlaying()).toBe(false)

    // Dispose cleans up both active playback and any in-flight fading instances immediately
    allowed = true
    nowMs += 500
    expect(player.play('先播一句')).toBe(true)
    nowMs += 500
    expect(player.play('再打断一句')).toBe(true)
    const fadingMasterGains = fake.gains.filter(
      g => g.connect.mock.calls.some(call => call[0] === fake.ctx.destination) && g.disconnect.mock.calls.length === 0,
    )
    expect(fadingMasterGains.length).toBeGreaterThanOrEqual(2)
    player.dispose()
    expect(player.isPlaying()).toBe(false)
    expect(fadingMasterGains.every(g => g.disconnect.mock.calls.length > 0)).toBe(true)
    expect(player.play('销毁后不播')).toBe(false)
  })

  it('cleans up partially created WebAudio nodes when play() throws mid-schedule', () => {
    const fake = createFakeAudioContext({ state: 'running', withFilter: true })
    let oscCallCount = 0
    const origCreateOsc = fake.ctx.createOscillator.bind(fake.ctx)
    fake.ctx.createOscillator = () => {
      oscCallCount += 1
      if (oscCallCount === 3) throw new Error('synthetic WebAudio failure')
      return origCreateOsc()
    }
    const player = createPetSpeechSfxPlayer({
      getAudioContext: () => fake.ctx,
      canPlay: () => true,
    })

    expect(player.play('你好呀')).toBe(false)
    expect(player.isPlaying()).toBe(false)
    expect(fake.oscillators.length).toBe(2)
    expect(fake.oscillators.every(o => o.stop.mock.calls.length >= 1 && o.disconnect.mock.calls.length >= 1)).toBe(true)
    expect(fake.gains.every(g => g.disconnect.mock.calls.length >= 1)).toBe(true)
    expect(fake.filters.every(f => f.disconnect.mock.calls.length >= 1)).toBe(true)
  })

  it('shapes pitch, lowpass cutoff, syllable length, and harmonic ratio across the 5 voice profiles', () => {
    const softDefault = planSpeechSyllables('早安呀，今天也要加油！')
    const soft = planSpeechSyllables('早安呀，今天也要加油！', undefined, 'soft')
    const bright = planSpeechSyllables('早安呀，今天也要加油！', undefined, 'bright')
    const warmLow = planSpeechSyllables('早安呀，今天也要加油！', undefined, 'warm-low')
    const crisp = planSpeechSyllables('早安呀，今天也要加油！', undefined, 'crisp')
    const off = planSpeechSyllables('早安呀，今天也要加油！', undefined, 'off')

    // 'soft' is the default and preserves baseline sound identically
    expect(soft).toEqual(softDefault)

    // 'bright': ~+14% baseHz, wider lowpass
    expect(bright.baseHz).toBe(Math.round(soft.baseHz * 1.14))
    expect(bright.filterHz).toBeGreaterThan(soft.filterHz)
    expect(bright.syllables[0]!.startHz).toBeGreaterThan(soft.syllables[0]!.startHz)

    // 'warm-low': ~-22% baseHz, softer/lower lowpass
    expect(warmLow.baseHz).toBe(Math.round(soft.baseHz * 0.78))
    expect(warmLow.filterHz).toBeLessThan(soft.filterHz)
    expect(warmLow.syllables[0]!.startHz).toBeLessThan(soft.syllables[0]!.startHz)

    // 'crisp': shorter syllables and stronger harmonic ratio
    expect(crisp.syllables[0]!.durationMs).toBeLessThan(soft.syllables[0]!.durationMs)
    const crispHarmonicRatio = crisp.syllables[0]!.harmonicGain / crisp.syllables[0]!.gain
    const softHarmonicRatio = soft.syllables[0]!.harmonicGain / soft.syllables[0]!.gain
    expect(crispHarmonicRatio).toBeGreaterThan(softHarmonicRatio + 0.05)
    expect(crisp.filterHz).toBeGreaterThan(soft.filterHz)

    // 'off': silent plan with zero syllables
    expect(off.syllables).toHaveLength(0)
    expect(off.totalDurationMs).toBe(0)
  })

  it('supports player default voiceProfile, setVoiceProfile(), per-play override, and zero-node mute for off', () => {
    vi.useFakeTimers()
    let nowMs = 1000
    const fake = createFakeAudioContext({ state: 'running', withFilter: true })
    const getAudioContext = vi.fn(() => fake.ctx)
    const player = createPetSpeechSfxPlayer(
      {
        getAudioContext,
        canPlay: () => true,
        now: () => nowMs,
      },
      { voiceProfile: 'off' },
    )

    // Default 'off' -> silent, creates zero WebAudio nodes and doesn't touch AudioContext
    expect(player.getVoiceProfile()).toBe('off')
    expect(player.play('你好呀')).toBe(false)
    expect(getAudioContext).not.toHaveBeenCalled()
    expect(fake.gains).toHaveLength(0)
    expect(fake.oscillators).toHaveLength(0)
    expect(fake.filters).toHaveLength(0)

    // Per-call voiceProfile overrides player default ('off' -> 'bright')
    const callCtx: PetSpeechSfxContext = { voiceProfile: 'bright' }
    expect(player.play('你好呀', undefined, callCtx)).toBe(true)
    expect(fake.filters).toHaveLength(1)
    const brightFilterHz = fake.filters[0]!.frequency.setValueAtTime.mock.calls[0]![0]

    // Runtime switch via setVoiceProfile('warm-low') lowers filter cutoff & pitch
    nowMs += 500
    const nextProfile: PetSpeechVoiceProfile = 'warm-low'
    player.setVoiceProfile(nextProfile)
    expect(player.getVoiceProfile()).toBe('warm-low')
    expect(player.play('换个低沉音色')).toBe(true)
    expect(fake.filters).toHaveLength(2)
    const warmLowFilterHz = fake.filters[1]!.frequency.setValueAtTime.mock.calls[0]![0]
    expect(warmLowFilterHz).toBeLessThan(brightFilterHz)

    // Per-call 'off' suppresses playback without creating any new nodes
    const gainsBeforeOff = fake.gains.length
    const oscsBeforeOff = fake.oscillators.length
    const filtersBeforeOff = fake.filters.length
    nowMs += 500
    expect(player.play('这句静音', undefined, { voiceProfile: 'off' })).toBe(false)
    expect(fake.gains).toHaveLength(gainsBeforeOff)
    expect(fake.oscillators).toHaveLength(oscsBeforeOff)
    expect(fake.filters).toHaveLength(filtersBeforeOff)

    // Switching to 'off' while playing smoothly stops active playback
    nowMs += 500
    expect(player.play('还在说话中')).toBe(true)
    expect(player.isPlaying()).toBe(true)
    player.setVoiceProfile('off')
    vi.advanceTimersByTime(50)
    expect(player.isPlaying()).toBe(false)

    player.dispose()
  })
})
