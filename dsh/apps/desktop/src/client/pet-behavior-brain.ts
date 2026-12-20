/**
 * 桌宠 4 层程序化行为大脑（Live2D-Ready Behavioral Brain）。
 * - Layer 1: 宏观姿态路由与阻尼过渡（listening / thinking / speaking / empathizing / celebrating / resting / sulking / idle）
 * - Layer 2: 38%/62% 非对称生理呼吸曲线与低频重心微摆
 * - Layer 3: 眼动先于头转（Eye-before-Head）、确定性微扫视（Micro-saccade）、思考视线偏转（Gaze Aversion）与扫视伴随眨眼
 * - Layer 4: 连续 Valence × Arousal 情绪调制与 RMS 实时口型参数（Live2D Cubism 对齐坐标）
 */
import type { PetChatAffectMood, PetCompanionState, PetMacroPosture, PetRigPoseFrame } from '@deepseek-ai/dsh-avenlo-pet/desktop'

export type PetBrainWorkState = 'idle' | 'thinking' | 'working' | 'result' | 'waiting' | 'success' | 'error'

export type PetCoDrivePhase = 'background' | 'spotlight' | 'paused' | 'escalate_prompt'

export interface PetBehaviorContext {
  readonly workState?: PetBrainWorkState | undefined
  readonly coDrivePhase?: PetCoDrivePhase | undefined
  readonly listening?: boolean | undefined
  readonly speaking?: boolean | undefined
  readonly resting?: PetCompanionState['resting'] | undefined
  readonly sulking?: boolean | undefined
  readonly sleeping?: boolean | undefined
  readonly chatAffect?: PetChatAffectMood | undefined
  readonly mood?: PetCompanionState['mood'] | undefined
  readonly anger?: number | undefined
  readonly reaction?: 'aha' | 'confused' | 'explored' | undefined
}

export interface PetBehaviorBrainOptions {
  readonly breathingHz?: number | undefined
  readonly seed?: number | undefined
}

export interface PetBehaviorStepInput {
  readonly dtMs: number
  readonly nowMs: number
  readonly paused: boolean
  readonly voicePulse: number
  readonly headYawDeg: number
  readonly headPitchDeg: number
  readonly translateXPx: number
  readonly translateYPx: number
  readonly scaleX: number
  readonly scaleY: number
}

export interface PetBehaviorBrainHandle {
  setContext(this: void, patch: Partial<PetBehaviorContext>): void
  setCursorTarget(this: void, nx: number, ny: number): void
  step(this: void, input: PetBehaviorStepInput): PetRigPoseFrame
  snapshot(this: void): PetRigPoseFrame
  reset(this: void): void
}

const DEFAULT_BREATHING_HZ = 0.24
const EYE_TAU_MS = 35
const POSTURE_TAU_MS = 140
const AVERT_TAU_MS = 160
const BLINK_CLOSE_MS = 55
const BLINK_OPEN_MS = 85
const BLINK_TOTAL_MS = BLINK_CLOSE_MS + BLINK_OPEN_MS
const BLINK_COOLDOWN_MS = 400
const SACCADE_BLINK_DISTANCE = 0.45

interface PosturePreset {
  readonly headRollDeg: number
  readonly browDelta: number
  readonly mouthForm: number
  readonly arousal: number
}

const POSTURE_PRESETS: Readonly<Record<PetMacroPosture, PosturePreset>> = {
  idle: { headRollDeg: 0, browDelta: 0, mouthForm: 0.14, arousal: 0.25 },
  listening: { headRollDeg: 0, browDelta: 0.25, mouthForm: 0.28, arousal: 0.56 },
  thinking: { headRollDeg: 0, browDelta: -0.18, mouthForm: -0.05, arousal: 0.48 },
  speaking: { headRollDeg: 0, browDelta: 0.2, mouthForm: 0.36, arousal: 0.72 },
  empathizing: { headRollDeg: 0, browDelta: 0.32, mouthForm: 0.22, arousal: 0.42 },
  celebrating: { headRollDeg: 0, browDelta: 0.55, mouthForm: 0.82, arousal: 0.88 },
  resting: { headRollDeg: 0, browDelta: -0.1, mouthForm: 0.12, arousal: 0.08 },
  sulking: { headRollDeg: 0, browDelta: -0.65, mouthForm: -0.55, arousal: 0.62 },
}

const CHAT_AFFECT_VALENCE: Readonly<Record<PetChatAffectMood, number>> = {
  happy: 0.55,
  shy: 0.18,
  curious: 0.15,
  neutral: 0,
  tsundere: -0.15,
  angry: -0.75,
}

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min

const round4 = (value: number): number => Math.round(value * 10000) / 10000

const dampAlpha = (dtMs: number, tauMs: number): number =>
  dtMs <= 0 ? 0 : tauMs <= 0 ? 1 : 1 - Math.exp(-dtMs / tauMs)

function createNeutralFrame(
  posture: PetMacroPosture,
  eyeOpen: number,
  valence: number,
  arousal: number,
  mouthForm: number,
): PetRigPoseFrame {
  return {
    posture,
    headAngleX: 0,
    headAngleY: 0,
    headAngleZ: 0,
    eyeBallX: 0,
    eyeBallY: 0,
    eyeOpenL: eyeOpen,
    eyeOpenR: eyeOpen,
    browDelta: 0,
    mouthOpenY: 0,
    mouthForm: round4(mouthForm),
    bodyAngleX: 0,
    breath: 0,
    valence: round4(valence),
    arousal: round4(arousal),
    translateXPx: 0,
    translateYPx: 0,
    scaleX: 1,
    scaleY: 1,
  }
}

function deriveMacroPosture(ctx: PetBehaviorContext): PetMacroPosture {
  if (ctx.sleeping === true || ctx.resting === 'sleep') return 'resting'
  if (ctx.sulking === true || (ctx.anger ?? 0) >= 0.55 || ctx.chatAffect === 'angry') return 'sulking'
  if (ctx.speaking === true) return 'speaking'
  if (ctx.listening === true) return 'listening'
  if (ctx.coDrivePhase === 'escalate_prompt' || ctx.coDrivePhase === 'paused') return 'empathizing'
  if (ctx.coDrivePhase === 'spotlight' || ctx.coDrivePhase === 'background') return 'thinking'
  if (ctx.workState === 'thinking' || ctx.workState === 'working') return 'thinking'
  if (ctx.chatAffect === 'happy' || ctx.reaction === 'aha' || ctx.workState === 'success') return 'celebrating'
  if (ctx.chatAffect === 'shy' || ctx.reaction === 'confused' || ctx.workState === 'waiting') return 'empathizing'
  return 'idle'
}

/** 计算非对称生理呼吸波形（38% 吸气上升，62% 呼气回落，均连续光滑）。 */
export function computeAsymmetricBreath(phase: number): number {
  const p = ((phase % 1) + 1) % 1
  return p < 0.38
    ? 0.5 - 0.5 * Math.cos(Math.PI * (p / 0.38))
    : 0.5 + 0.5 * Math.cos(Math.PI * ((p - 0.38) / 0.62))
}

export function createPetBehaviorBrain(options?: PetBehaviorBrainOptions): PetBehaviorBrainHandle {
  const breathingHz = options?.breathingHz === undefined ? DEFAULT_BREATHING_HZ : Math.max(0, options.breathingHz)
  const initialSeed = (options?.seed ?? 0x5f3759df) >>> 0

  let rngState = initialSeed
  const nextRandom = (): number => {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0
    return rngState / 0x100000000
  }

  let context: PetBehaviorContext = { workState: 'idle', resting: 'awake' }
  let cursorTargetX = 0
  let cursorTargetY = 0
  let prevTargetX = 0
  let prevTargetY = 0
  let eyeX = 0
  let eyeY = 0
  let microX = 0
  let microY = 0
  let saccadeTimerMs = 220
  let avertBlend = 0
  let breathPhase = 0
  let swayPhase = 0
  let blinkRemainingMs = 0
  let blinkCooldownMs = 0
  let nextBlinkMs = 3600
  let pendingSaccadeBlink = false
  let headRollDeg = 0
  let browDelta = 0
  let mouthForm = POSTURE_PRESETS.idle.mouthForm
  let valence = 0.1
  let arousal = POSTURE_PRESETS.idle.arousal

  let latestFrame: PetRigPoseFrame = createNeutralFrame(
    'idle',
    1,
    0.1,
    POSTURE_PRESETS.idle.arousal,
    POSTURE_PRESETS.idle.mouthForm,
  )

  const reset = (): void => {
    rngState = initialSeed
    eyeX = 0
    eyeY = 0
    microX = 0
    microY = 0
    saccadeTimerMs = 220
    avertBlend = 0
    breathPhase = 0
    swayPhase = 0
    blinkRemainingMs = 0
    blinkCooldownMs = 0
    nextBlinkMs = 3600
    pendingSaccadeBlink = false
    headRollDeg = 0
    browDelta = 0
    mouthForm = POSTURE_PRESETS.idle.mouthForm
    valence = 0.1
    arousal = POSTURE_PRESETS.idle.arousal
    const closed = context.sleeping === true || context.resting === 'sleep'
    latestFrame = createNeutralFrame(
      deriveMacroPosture(context),
      closed ? 0 : 1,
      0.1,
      POSTURE_PRESETS.idle.arousal,
      POSTURE_PRESETS.idle.mouthForm,
    )
  }

  return {
    setContext: (patch) => {
      context = { ...context, ...patch }
    },

    setCursorTarget: (nx, ny) => {
      const nextX = clamp(nx, -1, 1)
      const nextY = clamp(-ny, -1, 1)
      if (Math.hypot(nextX - prevTargetX, nextY - prevTargetY) >= SACCADE_BLINK_DISTANCE) {
        pendingSaccadeBlink = true
      }
      prevTargetX = nextX
      prevTargetY = nextY
      cursorTargetX = nextX
      cursorTargetY = nextY
    },

    step: (input) => {
      const dtMs = clamp(input.dtMs, 0, 200)
      const posture = deriveMacroPosture(context)
      const preset = POSTURE_PRESETS[posture]
      const closed = context.sleeping === true || context.resting === 'sleep'
      const restEyeOpen = closed ? 0 : (context.resting === 'nap' ? 0.35 : 1)

      if (input.paused) {
        pendingSaccadeBlink = false
        latestFrame = createNeutralFrame(posture, restEyeOpen, valence, preset.arousal, preset.mouthForm)
        return latestFrame
      }

      // Layer 1 & 4: 宏观姿态与连续 Valence/Arousal 情绪调制
      const moodValence = context.mood !== undefined ? (context.mood.warmth - 0.5) / 0.8 : 0
      const affectShift = context.chatAffect !== undefined ? CHAT_AFFECT_VALENCE[context.chatAffect] : 0
      const postureValence = posture === 'celebrating' ? 0.35 : (posture === 'sulking' ? -0.45 : 0)
      const targetValence = clamp(moodValence + affectShift - (context.anger ?? 0) * 0.7 + postureValence, -1, 1)

      const energyShift = context.mood !== undefined ? (context.mood.energy - 0.5) * 0.3 : 0
      const targetArousal = clamp(
        preset.arousal + energyShift + ((context.anger ?? 0) > 0.4 ? 0.2 : 0) + (context.speaking === true ? 0.18 : 0),
        0,
        1,
      )

      const postureAlpha = dampAlpha(dtMs, POSTURE_TAU_MS)
      valence += (targetValence - valence) * postureAlpha
      arousal += (targetArousal - arousal) * postureAlpha
      headRollDeg += (preset.headRollDeg - headRollDeg) * postureAlpha
      browDelta += (clamp(preset.browDelta + valence * 0.16, -1, 1) - browDelta) * postureAlpha
      mouthForm += (clamp(preset.mouthForm + valence * 0.28, -1, 1) - mouthForm) * postureAlpha

      // Layer 2: 非对称生理呼吸 + 重心轻摆
      let breath = 0
      let bodyAngleX = 0
      if (breathingHz > 0) {
        breathPhase = (breathPhase + (dtMs / 1000) * breathingHz * (0.88 + arousal * 0.32)) % 1
        breath = computeAsymmetricBreath(breathPhase)
        swayPhase = (swayPhase + (dtMs / 1000) * 0.14) % 1
        bodyAngleX = Math.sin(swayPhase * Math.PI * 2) * (posture === 'celebrating' ? 4.2 : 2.6)
      }

      // Layer 3: 眼动先于头转 + 微扫视 + 思考视线偏转 + 扫视伴随眨眼
      if (posture === 'resting') {
        microX = 0
        microY = 0
      } else {
        saccadeTimerMs -= dtMs
        if (saccadeTimerMs <= 0) {
          saccadeTimerMs = 150 + nextRandom() * 250
          microX = (nextRandom() * 2 - 1) * 0.055
          microY = (nextRandom() * 2 - 1) * 0.045
        }
      }

      avertBlend += ((posture === 'thinking' && context.coDrivePhase !== 'spotlight' ? 1 : 0) - avertBlend) * dampAlpha(dtMs, AVERT_TAU_MS)
      const eyeAlpha = dampAlpha(dtMs, EYE_TAU_MS)
      eyeX = clamp(eyeX + (clamp(cursorTargetX + microX + avertBlend * 0.22, -1, 1) - eyeX) * eyeAlpha, -1, 1)
      eyeY = clamp(eyeY + (clamp(cursorTargetY + microY + avertBlend * 0.28, -1, 1) - eyeY) * eyeAlpha, -1, 1)

      if (blinkCooldownMs > 0) blinkCooldownMs = Math.max(0, blinkCooldownMs - dtMs)
      if (blinkRemainingMs > 0) {
        blinkRemainingMs = Math.max(0, blinkRemainingMs - dtMs)
      } else {
        nextBlinkMs -= dtMs
        if (!closed && blinkCooldownMs <= 0 && (pendingSaccadeBlink || nextBlinkMs <= 0)) {
          blinkRemainingMs = Math.max(0, BLINK_TOTAL_MS - dtMs)
          blinkCooldownMs = BLINK_COOLDOWN_MS
          nextBlinkMs = 3200 + nextRandom() * 2000
        }
      }
      pendingSaccadeBlink = false

      let eyeOpen = restEyeOpen
      if (eyeOpen > 0.5 && blinkRemainingMs > 0) {
        const elapsed = BLINK_TOTAL_MS - blinkRemainingMs
        eyeOpen = elapsed < BLINK_CLOSE_MS ? 1 - elapsed / BLINK_CLOSE_MS : (elapsed - BLINK_CLOSE_MS) / BLINK_OPEN_MS
      }
      const clampedEyeOpen = clamp(eyeOpen, 0, 1)

      latestFrame = {
        posture,
        headAngleX: round4(clamp(input.headYawDeg * 5, -30, 30)),
        headAngleY: round4(clamp(input.headPitchDeg * 5, -30, 30)),
        headAngleZ: round4(headRollDeg),
        eyeBallX: round4(eyeX),
        eyeBallY: round4(eyeY),
        eyeOpenL: round4(clampedEyeOpen),
        eyeOpenR: round4(clampedEyeOpen),
        browDelta: round4(browDelta),
        mouthOpenY: round4(clamp(input.voicePulse, 0, 1)),
        mouthForm: round4(mouthForm),
        bodyAngleX: round4(bodyAngleX),
        breath: round4(breath),
        valence: round4(valence),
        arousal: round4(arousal),
        translateXPx: round4(input.translateXPx),
        translateYPx: round4(input.translateYPx),
        scaleX: round4(input.scaleX),
        scaleY: round4(input.scaleY),
      }
      return latestFrame
    },

    snapshot: () => latestFrame,
    reset,
  }
}
