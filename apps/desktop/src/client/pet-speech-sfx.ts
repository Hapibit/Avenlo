/**
 * Organic WebAudio speech-bubble sound synthesizer ("soft pet chatter") for the desktop pet.
 *
 * Design goals:
 * - Warm, non-harsh timbre: triangle fundamental + quiet octave sine harmonic + optional lowpass filter.
 * - Click-free envelopes: explicit linear attack & exponential release ramps per syllable, plus smooth
 *   master-gain fade-out on interruption/mute/TTS barge-in.
 * - Prosody & affect awareness: skips punctuation/whitespace/emoji, shapes pauses and pitch contours
 *   for `?`, `!`, `~`, `.`, and `,`, adapts base pitch/pace to pet mood/sleepiness, and decays gently
 *   on longer sentences so bubbles feel alive without becoming noisy.
 */

export type PetSpeechVoiceProfile = 'soft' | 'bright' | 'warm-low' | 'crisp' | 'off'

export interface PetSpeechSfxMood {
  readonly valence?: number | undefined
  readonly energy?: number | undefined
  readonly warmth?: number | undefined
  readonly anger?: number | undefined
  readonly sleepiness?: number | undefined
  readonly resting?: string | undefined
  readonly chatAffect?: string | undefined
  readonly affectPhase?: string | undefined
}

export interface PetSpeechSyllable {
  readonly delayMs: number
  readonly durationMs: number
  readonly startHz: number
  readonly endHz: number
  readonly harmonicHz: number
  readonly filterHz: number
  readonly gain: number
  readonly harmonicGain: number
  readonly char: string
}

export interface PetSpeechSfxPlan {
  readonly syllables: readonly PetSpeechSyllable[]
  readonly totalDurationMs: number
  readonly baseHz: number
  readonly filterHz: number
}

/** Minimal AudioParam surface required by the soft pet chatter synthesizer. */
export interface PetSpeechAudioParam {
  value: number
  setValueAtTime(value: number, startTime: number): unknown
  linearRampToValueAtTime?(value: number, endTime: number): unknown
  exponentialRampToValueAtTime?(value: number, endTime: number): unknown
  cancelScheduledValues?(cancelTime: number): unknown
}

/** Minimal GainNode surface required by the soft pet chatter synthesizer. */
export interface PetSpeechGainNode {
  readonly gain: PetSpeechAudioParam
  connect(destination: unknown): unknown
  disconnect(): void
}

/** Minimal OscillatorNode surface required by the soft pet chatter synthesizer. */
export interface PetSpeechOscillatorNode {
  type: OscillatorType
  readonly frequency: Pick<PetSpeechAudioParam, 'setValueAtTime' | 'exponentialRampToValueAtTime'>
  connect(destination: unknown): unknown
  disconnect(): void
  start(when?: number): void
  stop(when?: number): void
}

/** Minimal BiquadFilterNode surface required by the soft pet chatter synthesizer. */
export interface PetSpeechFilterNode {
  type: BiquadFilterType
  readonly frequency: Pick<PetSpeechAudioParam, 'setValueAtTime'>
  readonly Q: Pick<PetSpeechAudioParam, 'setValueAtTime'>
  connect(destination: unknown): unknown
  disconnect(): void
}

/** Minimal WebAudio context surface accepted by {@link createPetSpeechSfxPlayer}. */
export interface PetSpeechAudioContext {
  readonly state: AudioContextState
  readonly currentTime: number
  readonly destination: unknown
  createGain(): PetSpeechGainNode
  createOscillator(): PetSpeechOscillatorNode
  createBiquadFilter?(): PetSpeechFilterNode
}

export interface PetSpeechSfxHost {
  readonly getAudioContext: () => PetSpeechAudioContext | undefined
  readonly canPlay: () => boolean
  readonly now?: () => number
  readonly voiceProfile?: PetSpeechVoiceProfile | undefined
}

export interface PetSpeechSfxPlayerOptions {
  readonly voiceProfile?: PetSpeechVoiceProfile | undefined
}

export interface PetSpeechSfxPlayOptions {
  readonly dedupeWindowMs?: number
  readonly voiceProfile?: PetSpeechVoiceProfile | undefined
}

export type PetSpeechSfxContext = PetSpeechSfxPlayOptions

export interface PetSpeechSfxPlayer {
  readonly play: (text: string, mood?: PetSpeechSfxMood, options?: PetSpeechSfxPlayOptions) => boolean
  readonly stop: (fadeMs?: number) => void
  readonly dispose: () => void
  readonly isPlaying: () => boolean
  readonly setVoiceProfile: (profile: PetSpeechVoiceProfile) => void
  readonly getVoiceProfile: () => PetSpeechVoiceProfile
}

const MAX_SYLLABLES = 9
const DEFAULT_DEDUPE_WINDOW_MS = 280
const DEFAULT_INTERRUPT_FADE_MS = 28
const MIN_GAIN_FLOOR = 0.0001
const MAX_SYLLABLE_GAIN = 0.048
const PENTATONIC_RATIOS = [0.944, 1.0, 1.059, 1.122, 1.189, 1.26] as const
const LONG_DECAY_CURVE = [1.0, 1.0, 0.98, 0.91, 0.83, 0.74, 0.66, 0.58, 0.51] as const

const SYSTEM_STATUS_PREFIXES = [
  // pet-document.ts labels & renderer lifecycle statuses
  '等待所属会话连接桌宠',
  '等待连接',
  '正在准备形象',
  '准备形象',
  '形象素材准备失败',
  '桌宠连接暂不可用',
  '无法识别桌宠消息',
  '当前形象尚未就绪',
  '已入睡',
  '已保留原形象',
  '形象已准备',
  '桌宠画面恢复失败',
  '动作播放失败',
  '睡眠动作播放失败',
  '无法连接桌面桥接',
  '收到未知桌面消息',
  '动作未执行：',
  // Balance, whisper, and file-drop error/status notices
  '正在查询余额',
  '余额不可用',
  '余额查询失败',
  '正在想',
  '碎碎念暂不可用',
  '拖入文件发送失败',
  '附带文件发送失败',
  '发送附带文件失败',
  '没有读到可用的文件内容',
  '投喂文件未完成',
  '已将附带文件发送到对话',
  '当前对话暂不支持直接读取内联媒体',
  // Voice call & PTT status notices
  '正在接通语音',
  '桌宠正在说话',
  '正在处理这轮对话',
  '通话已静音',
  '通话中',
  '通话已结束',
  '通话失败',
  '通话停止未确认',
  '语音模块尚未接通',
  '多宠语音暂未接通',
  '当前没有进行中的通话',
  '已打断当前语音',
  '正在按住对讲',
  '已松开对讲',
  '正在识别发送',
  '正在听你说',
  '正在听写',
  // Chat composer & session status notices
  '正在发送',
  '已发送到对话',
  '已切换会话',
  '已切换对话',
  '已回应',
  '发送失败',
  '发送未确认',
  '消息须为',
  '待处理消息已满',
  '此消息重试次数已达上限',
  '请先发送或清空当前草稿',
  '请先选择一个对话',
  '无法打开新会话',
] as const

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/u
const LATIN_WORD_CHAR_RE = /[A-Za-z0-9]/u
const SOFT_PAUSE_RE = /[，、,;；:：]/u
const ELLIPSIS_RE = /[…]/u
const QUESTION_RE = /[？?]/u
const EXCLAIM_RE = /[！!]/u
const TILDE_RE = /[~～]/u
const PERIOD_RE = /[。.]/u

interface MoodVoiceProfile {
  readonly baseHz: number
  readonly filterHz: number
  readonly stepMs: number
  readonly durationMs: number
  readonly gainScale: number
  readonly pitchSwing: number
}

interface VoiceProfileTuning {
  readonly baseHzScale: number
  readonly filterHzScale: number
  readonly durationScale: number
  readonly stepScale: number
  readonly harmonicGainRatio: number
  readonly filterQ: number
}

const VOICE_PROFILE_TUNINGS: Record<Exclude<PetSpeechVoiceProfile, 'off'>, VoiceProfileTuning> = {
  soft: {
    baseHzScale: 1,
    filterHzScale: 1,
    durationScale: 1,
    stepScale: 1,
    harmonicGainRatio: 0.24,
    filterQ: 1.35,
  },
  bright: {
    baseHzScale: 1.14,
    filterHzScale: 1.18,
    durationScale: 0.96,
    stepScale: 0.96,
    harmonicGainRatio: 0.28,
    filterQ: 1.25,
  },
  'warm-low': {
    baseHzScale: 0.78,
    filterHzScale: 0.78,
    durationScale: 1.08,
    stepScale: 1.04,
    harmonicGainRatio: 0.18,
    filterQ: 1.1,
  },
  crisp: {
    baseHzScale: 1.06,
    filterHzScale: 1.24,
    durationScale: 0.78,
    stepScale: 0.88,
    harmonicGainRatio: 0.34,
    filterQ: 1.45,
  },
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function resolveMoodProfile(mood?: PetSpeechSfxMood): MoodVoiceProfile {
  const affect = mood?.chatAffect?.toLowerCase() ?? ''
  const affectPhase = mood?.affectPhase?.toLowerCase() ?? ''
  const resting = mood?.resting?.toLowerCase() ?? ''
  const sleepiness = mood?.sleepiness ?? 0
  const anger = mood?.anger ?? 0
  const valence = mood?.valence ?? 0.55
  const energy = mood?.energy ?? 0.55
  const warmth = mood?.warmth ?? 0.55

  if (
    sleepiness >= 0.62
    || resting === 'nap'
    || resting === 'sleep'
    || affect === 'sleepy'
    || affect === 'tired'
    || affectPhase === 'groggy'
  ) {
    return {
      baseHz: 372,
      filterHz: 1280,
      stepMs: 110,
      durationMs: 68,
      gainScale: 0.74,
      pitchSwing: 0.75,
    }
  }

  if (
    anger >= 0.45
    || affect === 'sulking'
    || affect === 'pout'
    || affect === 'grumpy'
    || affect === 'angry'
    || affectPhase === 'sulking'
    || affectPhase === 'protest'
    || affectPhase === 'tail-slap'
  ) {
    return {
      baseHz: 404,
      filterHz: 1480,
      stepMs: 88,
      durationMs: 56,
      gainScale: 0.94,
      pitchSwing: 1.05,
    }
  }

  if (affect === 'tsundere' || affectPhase === 'warn') {
    return {
      baseHz: 432,
      filterHz: 1620,
      stepMs: 82,
      durationMs: 52,
      gainScale: 0.96,
      pitchSwing: 1.12,
    }
  }

  if (affect === 'shy') {
    return {
      baseHz: 486,
      filterHz: 1520,
      stepMs: 96,
      durationMs: 56,
      gainScale: 0.82,
      pitchSwing: 0.88,
    }
  }

  if (affect === 'curious') {
    return {
      baseHz: 492,
      filterHz: 1840,
      stepMs: 82,
      durationMs: 56,
      gainScale: 0.97,
      pitchSwing: 1.2,
    }
  }

  if (
    affect === 'happy'
    || affect === 'playful'
    || affect === 'celebrate'
    || affect === 'excited'
    || (valence >= 0.68 && energy >= 0.62)
  ) {
    return {
      baseHz: 508,
      filterHz: 1920,
      stepMs: 78,
      durationMs: 54,
      gainScale: 1.03,
      pitchSwing: 1.15,
    }
  }

  if (
    affect === 'warm'
    || affect === 'comfort'
    || affect === 'gentle'
    || warmth >= 0.72
  ) {
    return {
      baseHz: 446,
      filterHz: 1560,
      stepMs: 92,
      durationMs: 62,
      gainScale: 0.92,
      pitchSwing: 0.9,
    }
  }

  const valenceOffset = (clamp(valence, 0, 1) - 0.55) * 44
  const energyOffset = (clamp(energy, 0, 1) - 0.55) * 28
  return {
    baseHz: Math.round(clamp(462 + valenceOffset + energyOffset, 390, 535)),
    filterHz: Math.round(clamp(1680 + energyOffset * 8, 1380, 1980)),
    stepMs: Math.round(clamp(86 - energyOffset * 0.25, 76, 102)),
    durationMs: 58,
    gainScale: 0.96,
    pitchSwing: 1.0,
  }
}

/**
 * Determine whether a bubble text represents pet speech that should produce vocalized sfx
 * (as opposed to blank strings, pure punctuation/emoji, or system status notices).
 */
export function shouldPlaySpeechSfxForText(rawText: string): boolean {
  const text = rawText.trim()
  if (text.length === 0) return false
  for (const prefix of SYSTEM_STATUS_PREFIXES) {
    if (text.startsWith(prefix)) return false
  }
  for (const ch of text) {
    if (CJK_RE.test(ch) || LATIN_WORD_CHAR_RE.test(ch)) return true
  }
  return false
}

interface MutableSyllable {
  delayMs: number
  durationMs: number
  startHz: number
  endHz: number
  harmonicHz: number
  filterHz: number
  gain: number
  harmonicGain: number
  char: string
}

/**
 * Convert bubble text, current pet mood, and voice profile into a deterministic, prosody-shaped syllable plan.
 * Pure function suitable for direct unit testing.
 */
export function planSpeechSyllables(
  rawText: string,
  mood?: PetSpeechSfxMood,
  voiceProfile: PetSpeechVoiceProfile = 'soft',
): PetSpeechSfxPlan {
  if (voiceProfile === 'off') {
    return { syllables: [], totalDurationMs: 0, baseHz: 0, filterHz: 0 }
  }
  const tuning = VOICE_PROFILE_TUNINGS[voiceProfile]
  const moodProfile = resolveMoodProfile(mood)
  const profile: MoodVoiceProfile = {
    baseHz: Math.round(moodProfile.baseHz * tuning.baseHzScale),
    filterHz: Math.round(moodProfile.filterHz * tuning.filterHzScale),
    stepMs: Math.round(moodProfile.stepMs * tuning.stepScale),
    durationMs: Math.round(moodProfile.durationMs * tuning.durationScale),
    gainScale: moodProfile.gainScale,
    pitchSwing: moodProfile.pitchSwing,
  }
  const text = rawText.trim()
  if (!shouldPlaySpeechSfxForText(text)) {
    return { syllables: [], totalDurationMs: 0, baseHz: profile.baseHz, filterHz: profile.filterHz }
  }

  const chars = Array.from(text)
  const syllables: MutableSyllable[] = []
  let cursorMs = 0
  let cjkCount = 0
  let lastRatioIndex = -1
  let pendingPauseMs = 0

  const pushSyllable = (ch: string): void => {
    if (syllables.length >= MAX_SYLLABLES) return
    const idx = syllables.length
    const code = ch.codePointAt(0) ?? 0
    let ratioIdx = (code + idx * 7) % PENTATONIC_RATIOS.length
    if (ratioIdx === lastRatioIndex) {
      ratioIdx = (ratioIdx + 1) % PENTATONIC_RATIOS.length
    }
    lastRatioIndex = ratioIdx
    const baseRatio = PENTATONIC_RATIOS[ratioIdx] ?? 1
    const tunedRatio = 1 + (baseRatio - 1) * profile.pitchSwing
    const microDetune = 1 + (((code * 13 + idx * 17) % 7) - 3) * 0.005
    const startHz = Math.round(clamp(profile.baseHz * tunedRatio * microDetune, 180, 1080))
    const glideRatio = idx % 2 === 0 ? 1.038 : 0.978
    const endHz = Math.round(clamp(startHz * glideRatio, 160, 1160))
    const decay = LONG_DECAY_CURVE[idx] ?? 0.5
    const gain = Number(clamp(0.039 * profile.gainScale * decay, 0.008, MAX_SYLLABLE_GAIN).toFixed(4))
    const harmonicGain = Number((gain * tuning.harmonicGainRatio).toFixed(4))

    if (idx > 0) {
      cursorMs += profile.stepMs + pendingPauseMs
    }
    pendingPauseMs = 0

    syllables.push({
      delayMs: cursorMs,
      durationMs: profile.durationMs,
      startHz,
      endHz,
      harmonicHz: Math.round(startHz * 2),
      filterHz: Math.round(clamp(profile.filterHz + (startHz - profile.baseHz) * 1.4, 820, 3200)),
      gain,
      harmonicGain,
      char: ch,
    })
  }

  let i = 0
  while (i < chars.length) {
    const ch = chars[i]
    if (ch === undefined) break
    if (CJK_RE.test(ch)) {
      cjkCount += 1
      // First 4 CJK characters play naturally; beyond that, stride every 2nd char to avoid machine-gun chatter.
      const shouldEmit = syllables.length < 4 || cjkCount % 2 === 1
      if (shouldEmit) pushSyllable(ch)
      i += 1
      continue
    }

    if (LATIN_WORD_CHAR_RE.test(ch)) {
      let wordLen = 0
      const wordStartChar = ch
      let midChar = ch
      while (i < chars.length) {
        const currentChar = chars[i]
        if (currentChar === undefined || !LATIN_WORD_CHAR_RE.test(currentChar)) break
        if (wordLen === 3) midChar = currentChar
        wordLen += 1
        i += 1
      }
      pushSyllable(wordStartChar)
      if (wordLen >= 7 && syllables.length < MAX_SYLLABLES) {
        pushSyllable(midChar)
      }
      continue
    }

    const prev = syllables[syllables.length - 1]
    if (QUESTION_RE.test(ch)) {
      if (prev !== undefined) {
        prev.startHz = Math.round(clamp(prev.startHz * 1.05, 180, 1100))
        prev.endHz = Math.round(clamp(prev.startHz * 1.13, 190, 1200))
        prev.harmonicHz = Math.round(prev.startHz * 2)
      }
      pendingPauseMs = Math.max(pendingPauseMs, 118)
    } else if (EXCLAIM_RE.test(ch)) {
      if (prev !== undefined) {
        prev.startHz = Math.round(clamp(prev.startHz * 1.07, 180, 1120))
        prev.endHz = Math.round(clamp(prev.endHz * 1.08, 180, 1200))
        prev.harmonicHz = Math.round(prev.startHz * 2)
        prev.gain = Number(clamp(prev.gain * 1.09, 0.008, MAX_SYLLABLE_GAIN).toFixed(4))
        prev.harmonicGain = Number((prev.gain * tuning.harmonicGainRatio).toFixed(4))
      }
      pendingPauseMs = Math.max(pendingPauseMs, 102)
    } else if (TILDE_RE.test(ch)) {
      if (prev !== undefined) {
        prev.durationMs = Math.round(prev.durationMs * 1.16)
        prev.endHz = Math.round(clamp(prev.startHz * 1.06, 180, 1160))
      }
      pendingPauseMs = Math.max(pendingPauseMs, 88)
    } else if (PERIOD_RE.test(ch)) {
      if (prev !== undefined) {
        prev.endHz = Math.round(clamp(prev.startHz * 0.93, 160, 1080))
      }
      pendingPauseMs = Math.max(pendingPauseMs, 120)
    } else if (ELLIPSIS_RE.test(ch)) {
      pendingPauseMs = Math.max(pendingPauseMs, 110)
    } else if (SOFT_PAUSE_RE.test(ch)) {
      pendingPauseMs = Math.max(pendingPauseMs, 82)
    }
    i += 1
  }

  const last = syllables[syllables.length - 1]
  const totalDurationMs = last === undefined ? 0 : last.delayMs + last.durationMs + 16
  return {
    syllables,
    totalDurationMs,
    baseHz: profile.baseHz,
    filterHz: profile.filterHz,
  }
}

interface ActivePlayback {
  readonly masterGain: PetSpeechGainNode
  readonly filter?: PetSpeechFilterNode
  readonly oscillators: PetSpeechOscillatorNode[]
  readonly syllableGains: PetSpeechGainNode[]
  cleanupTimer?: ReturnType<typeof setTimeout> | undefined
  fadeTimer?: ReturnType<typeof setTimeout> | undefined
}

function safeDisconnect(node: { disconnect?: () => void } | undefined): void {
  if (node !== undefined && typeof node.disconnect === 'function') {
    try { node.disconnect() } catch { /* Ignore disconnect errors in synthetic or closed contexts. */ }
  }
}

/**
 * Create a speech-bubble WebAudio player with smooth fade-out interruption,
 * deduplication, and strict AudioContext/timer cleanup.
 */
export function createPetSpeechSfxPlayer(
  host: PetSpeechSfxHost,
  playerOptions?: PetSpeechSfxPlayerOptions,
): PetSpeechSfxPlayer {
  const now = host.now ?? (() => Date.now())
  let disposed = false
  let currentVoiceProfile: PetSpeechVoiceProfile = playerOptions?.voiceProfile ?? host.voiceProfile ?? 'soft'
  let active: ActivePlayback | undefined
  const fadingInstances = new Set<ActivePlayback>()
  let lastPlayedText = ''
  let lastPlayedAt = Number.NEGATIVE_INFINITY

  const teardownPlayback = (playback: ActivePlayback): void => {
    fadingInstances.delete(playback)
    if (playback.cleanupTimer !== undefined) {
      clearTimeout(playback.cleanupTimer)
      playback.cleanupTimer = undefined
    }
    if (playback.fadeTimer !== undefined) {
      clearTimeout(playback.fadeTimer)
      playback.fadeTimer = undefined
    }
    for (const osc of playback.oscillators) {
      try { osc.stop() } catch { /* Oscillator may already have stopped. */ }
      safeDisconnect(osc)
    }
    playback.oscillators.length = 0
    for (const gain of playback.syllableGains) {
      safeDisconnect(gain)
    }
    playback.syllableGains.length = 0
    safeDisconnect(playback.filter)
    safeDisconnect(playback.masterGain)
    if (active === playback) active = undefined
  }

  const stop = (fadeMs = DEFAULT_INTERRUPT_FADE_MS): void => {
    if (fadeMs <= 0) {
      for (const fading of Array.from(fadingInstances)) {
        teardownPlayback(fading)
      }
    }
    const current = active
    if (current === undefined) return
    active = undefined
    if (current.cleanupTimer !== undefined) {
      clearTimeout(current.cleanupTimer)
      current.cleanupTimer = undefined
    }
    if (current.fadeTimer !== undefined) {
      clearTimeout(current.fadeTimer)
      current.fadeTimer = undefined
    }
    const ctx = host.getAudioContext()
    if (fadeMs <= 0 || ctx === undefined || ctx.state !== 'running') {
      teardownPlayback(current)
      return
    }
    try {
      const t0 = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0
      const fadeSec = Math.max(0.008, fadeMs / 1000)
      const param = current.masterGain.gain
      if (typeof param.cancelScheduledValues === 'function') {
        param.cancelScheduledValues(t0)
      }
      const currentVal = typeof param.value === 'number' && Number.isFinite(param.value) && param.value > MIN_GAIN_FLOOR
        ? param.value
        : 1
      param.setValueAtTime(currentVal, t0)
      param.linearRampToValueAtTime?.(MIN_GAIN_FLOOR, t0 + fadeSec)
      fadingInstances.add(current)
      current.fadeTimer = setTimeout(() => {
        current.fadeTimer = undefined
        teardownPlayback(current)
      }, Math.ceil(fadeMs) + 8)
    } catch {
      teardownPlayback(current)
    }
  }

  const play = (
    rawText: string,
    mood?: PetSpeechSfxMood,
    options?: PetSpeechSfxPlayOptions,
  ): boolean => {
    const voiceProfile = options?.voiceProfile ?? currentVoiceProfile
    if (disposed || voiceProfile === 'off' || !host.canPlay()) {
      stop()
      return false
    }
    const normalized = rawText.trim()
    if (!shouldPlaySpeechSfxForText(normalized)) {
      stop()
      return false
    }
    const dedupeWindowMs = options?.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS
    const timestamp = now()
    if (normalized === lastPlayedText && timestamp - lastPlayedAt < dedupeWindowMs) {
      return false
    }

    const ctx = host.getAudioContext()
    // Never auto-resume a suspended AudioContext on passive bubble updates; wait for user gesture unlock.
    if (ctx === undefined || ctx.state !== 'running') {
      return false
    }

    const plan = planSpeechSyllables(normalized, mood, voiceProfile)
    if (plan.syllables.length === 0) {
      stop()
      return false
    }

    const tuning = VOICE_PROFILE_TUNINGS[voiceProfile]
    stop(DEFAULT_INTERRUPT_FADE_MS)

    let masterGain: PetSpeechGainNode | undefined
    let filter: PetSpeechFilterNode | undefined
    const oscillators: PetSpeechOscillatorNode[] = []
    const syllableGains: PetSpeechGainNode[] = []
    try {
      const t0 = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0
      masterGain = ctx.createGain()
      masterGain.gain.setValueAtTime(1, t0)
      masterGain.connect(ctx.destination)

      if (typeof ctx.createBiquadFilter === 'function') {
        filter = ctx.createBiquadFilter()
        filter.type = 'lowpass'
        filter.frequency.setValueAtTime(plan.filterHz, t0)
        filter.Q.setValueAtTime(tuning.filterQ, t0)
        filter.connect(masterGain)
      }
      const targetNode: PetSpeechFilterNode | PetSpeechGainNode = filter ?? masterGain

      for (const syl of plan.syllables) {
        const start = t0 + syl.delayMs / 1000
        const durationSec = Math.max(0.032, syl.durationMs / 1000)
        const attackSec = Math.min(0.011, durationSec * 0.24)
        const stopAt = start + durationSec + 0.008

        const sylGain = ctx.createGain()
        sylGain.gain.setValueAtTime(MIN_GAIN_FLOOR, start)
        sylGain.gain.linearRampToValueAtTime?.(syl.gain, start + attackSec)
        sylGain.gain.exponentialRampToValueAtTime?.(MIN_GAIN_FLOOR, start + durationSec)
        sylGain.connect(targetNode)
        syllableGains.push(sylGain)

        const fundamental = ctx.createOscillator()
        fundamental.type = 'triangle'
        fundamental.frequency.setValueAtTime(syl.startHz, start)
        fundamental.frequency.exponentialRampToValueAtTime?.(syl.endHz, start + durationSec)
        fundamental.connect(sylGain)
        fundamental.start(start)
        fundamental.stop(stopAt)
        oscillators.push(fundamental)

        const harmonicGain = ctx.createGain()
        harmonicGain.gain.setValueAtTime(MIN_GAIN_FLOOR, start)
        harmonicGain.gain.linearRampToValueAtTime?.(syl.harmonicGain, start + attackSec)
        harmonicGain.gain.exponentialRampToValueAtTime?.(MIN_GAIN_FLOOR, start + durationSec * 0.88)
        harmonicGain.connect(targetNode)
        syllableGains.push(harmonicGain)

        const harmonic = ctx.createOscillator()
        harmonic.type = 'sine'
        harmonic.frequency.setValueAtTime(syl.harmonicHz, start)
        harmonic.frequency.exponentialRampToValueAtTime?.(Math.round(syl.endHz * 2), start + durationSec * 0.9)
        harmonic.connect(harmonicGain)
        harmonic.start(start)
        harmonic.stop(stopAt)
        oscillators.push(harmonic)
      }

      const playback: ActivePlayback = {
        masterGain,
        ...(filter === undefined ? {} : { filter }),
        oscillators,
        syllableGains,
      }
      playback.cleanupTimer = setTimeout(() => {
        playback.cleanupTimer = undefined
        teardownPlayback(playback)
      }, plan.totalDurationMs + 40)

      active = playback
      lastPlayedText = normalized
      lastPlayedAt = timestamp
      return true
    } catch {
      for (const osc of oscillators) {
        try { osc.stop() } catch { /* Ignore partially started oscillators. */ }
        safeDisconnect(osc)
      }
      for (const gain of syllableGains) {
        safeDisconnect(gain)
      }
      safeDisconnect(filter)
      safeDisconnect(masterGain)
      return false
    }
  }

  const setVoiceProfile = (profile: PetSpeechVoiceProfile): void => {
    currentVoiceProfile = profile
    if (profile === 'off') {
      stop()
    }
  }

  const getVoiceProfile = (): PetSpeechVoiceProfile => currentVoiceProfile

  const dispose = (): void => {
    disposed = true
    stop(0)
  }

  return {
    play,
    stop,
    dispose,
    isPlaying: () => active !== undefined,
    setVoiceProfile,
    getVoiceProfile,
  }
}
