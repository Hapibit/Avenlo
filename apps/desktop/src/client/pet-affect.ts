/**
 * 桌宠纯内存瞬态情绪状态机（TransientAffect）。
 * 仅在桌宠渲染生命周期内维护交互情绪与四阶惹毛/哄好闭环，绝不读写 persona.json 或持久人设。
 */
import type { PetChatAffectMood, PetCompanionState, PetFeedingTreat, PetGestureKind } from '@deepseek-ai/dsh-avenlo-pet/desktop'

/** 桌宠瞬态情绪阶段：常态、L1 傲娇警告、L2 敲屏抗议、L3 甩尾拍脸、L4 背身赌气、软睡惊醒迷糊。 */
export type PetAffectPhase = 'normal' | 'warn' | 'protest' | 'tail-slap' | 'sulking' | 'groggy'

/** 纯内存瞬态情绪快照，所有标量均归一化到 [0, 1]。 */
export interface TransientAffect {
  readonly affection: number
  readonly patience: number
  readonly mischief: number
  readonly sleepiness: number
  readonly phase: PetAffectPhase
  readonly updatedAt: number
  readonly lastTailSlapAt: number
  readonly pokeCountInWindow: number
}

/** 状态机可注入时钟与冷却参数，便于确定性单测。 */
export interface PetAffectOptions {
  /** 单调或系统毫秒时钟；默认 `Date.now`。 */
  readonly now?: () => number
  /** L3 破屏甩尾特效冷却毫秒数；默认 15 分钟。 */
  readonly tailSlapCooldownMs?: number
  /** 连戳计数滑动窗口毫秒数；默认 4000ms。 */
  readonly pokeWindowMs?: number
  /** 情绪向基线恢复的指数衰减时间常数毫秒数；默认 48000ms。 */
  readonly decayTauMs?: number
  /** 动态宠物显示名称读取回调。 */
  readonly getPetName?: () => string
}

/** 一次交互或外部情绪输入驱动后的表现指令。 */
export interface PetAffectReaction {
  readonly state: TransientAffect
  /** 按优先级排列的候选动作名称，由文档层匹配当前形象可用目录播放。 */
  readonly preferredActions: readonly string[]
  /** 可选的即时俏皮气泡台词。 */
  readonly bubbleText?: string
  /** 是否触发 L3 破屏巨鲸尾横扫与水珠溅屏特效。 */
  readonly triggerTailSlapFx?: boolean
  /** L3 冲近镜头缩放倍率（如 1.22）。 */
  readonly rushScale?: number
  /** 是否在交互点绽放粉心与星光脉冲。 */
  readonly heartPulse?: boolean
  /** 是否处于背身赌气态（背对主窗口 `primarySide`）。 */
  readonly reverseFacing?: boolean
  /** 前置动作播放结束后的串联后续动作（如惊醒后接超大伸懒腰）。 */
  readonly followUpAction?: string
}

/** 纯内存瞬态情绪控制器接口。 */
export interface PetAffectController {
  /** 读取按当前时刻完成指数衰减后的瞬态情绪快照。 */
  snapshot(): TransientAffect
  /** 当前是否处于不开心或赌气状态（warn / protest / tail-slap / sulking）。 */
  isUpset(): boolean
  /** 同步伴侣生理与作息基线（只读调制基线，不回写）。 */
  syncCompanion(companion?: PetCompanionState): TransientAffect
  /** 处理点戳挑衅或深夜/午睡强戳，推进 L1–L4 四阶升级。 */
  onPoke(context?: { readonly lateOrNap?: boolean }): PetAffectReaction
  /** 处理高速甩抛撞墙冲击。 */
  onWallImpact(speed: number): PetAffectReaction
  /** 处理软睡中被戳醒：先进 groggy 播惊醒，再串联超大伸懒腰。 */
  onSoftSleepWakePoke(): PetAffectReaction
  /** 完成 groggy 伸懒腰后恢复清醒常态。 */
  completeGroggyStretch(): TransientAffect
  /** L3 甩尾动作收尾后转入 L4 背身赌气。 */
  enterSulkingAfterTailSlap(): TransientAffect
  /** 处理头顶慢滑顺毛、肚皮挠痒或安慰手势。 */
  onGesture(kind: PetGestureKind): PetAffectReaction
  /** 处理三格小食盘投喂（正餐 / 冰西瓜解渴降火 / Token 彩蛋）。 */
  onFeeding(treat: PetFeedingTreat): PetAffectReaction
  /** 处理聊天或语音回复落定后的 0-Token 轻情绪同步。 */
  onChatAffect(mood: PetChatAffectMood, intensity: number): PetAffectReaction
}

const BASE_AFFECTION = 0.56
const BASE_PATIENCE = 0.84
const BASE_MISCHIEF = 0.34
const BASE_SLEEPINESS = 0.2
const DEFAULT_TAIL_SLAP_COOLDOWN_MS = 15 * 60_000
const DEFAULT_POKE_WINDOW_MS = 6000
const DEFAULT_DECAY_TAU_MS = 48_000

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function approachBaseline(current: number, baseline: number, dtMs: number, tauMs: number): number {
  if (dtMs <= 0 || tauMs <= 0) return clamp01(current)
  const factor = Math.exp(-dtMs / tauMs)
  return clamp01(baseline + (current - baseline) * factor)
}

/**
 * 创建纯内存瞬态情绪状态机实例。
 * @param options 可选时钟与冷却参数。
 * @returns 独立于持久人设的内存情绪状态机。
 */
export function createPetAffect(options: PetAffectOptions = {}): PetAffectController {
  const clock = options.now ?? (() => Date.now())
  const tailSlapCooldownMs = options.tailSlapCooldownMs ?? DEFAULT_TAIL_SLAP_COOLDOWN_MS
  const pokeWindowMs = options.pokeWindowMs ?? DEFAULT_POKE_WINDOW_MS
  const decayTauMs = options.decayTauMs ?? DEFAULT_DECAY_TAU_MS

  let baseSleepiness = BASE_SLEEPINESS
  let basePatience = BASE_PATIENCE
  let affection = BASE_AFFECTION
  let patience = BASE_PATIENCE
  let mischief = BASE_MISCHIEF
  let sleepiness = BASE_SLEEPINESS
  let phase: PetAffectPhase = 'normal'
  let updatedAt = clock()
  let lastTailSlapAt = Number.NEGATIVE_INFINITY
  const pokeTimestamps: number[] = []
  let lineCursor = 0
  let petName = '大肥鱼'
  const resolveName = (): string => options.getPetName?.().trim() || petName

  const prunePokes = (now: number): number => {
    while (pokeTimestamps.length > 0 && now - (pokeTimestamps[0] ?? 0) > pokeWindowMs) {
      pokeTimestamps.shift()
    }
    return pokeTimestamps.length
  }

  const decayTo = (now: number): void => {
    const dt = Math.max(0, now - updatedAt)
    if (dt > 0) {
      // 背身赌气期耐心自然恢复较慢，鼓励通过顺毛或投喂哄好，但长时间静置也会温和消气。
      const effectiveTau = phase === 'sulking' ? decayTauMs * 2.4 : decayTauMs
      affection = approachBaseline(affection, BASE_AFFECTION, dt, decayTauMs)
      patience = approachBaseline(patience, basePatience, dt, effectiveTau)
      mischief = approachBaseline(mischief, BASE_MISCHIEF, dt, decayTauMs)
      sleepiness = approachBaseline(sleepiness, baseSleepiness, dt, decayTauMs)
      updatedAt = now
      if (
        (phase === 'sulking' && patience >= 0.66)
        || ((phase === 'warn' || phase === 'protest') && patience >= 0.68 && prunePokes(now) === 0)
        || (phase === 'groggy' && dt >= 12_000)
      ) {
        phase = 'normal'
      }
    }
    prunePokes(now)
  }

  const buildSnapshot = (now: number): TransientAffect => ({
    affection: Math.round(affection * 1000) / 1000,
    patience: Math.round(patience * 1000) / 1000,
    mischief: Math.round(mischief * 1000) / 1000,
    sleepiness: Math.round(sleepiness * 1000) / 1000,
    phase,
    updatedAt: now,
    lastTailSlapAt,
    pokeCountInWindow: pokeTimestamps.length,
  })

  const triggerOrFallbackTailSlap = (now: number, reasonBubble: string): PetAffectReaction => {
    const canTailSlap = now - lastTailSlapAt >= tailSlapCooldownMs
    if (canTailSlap) {
      lastTailSlapAt = now
      phase = 'tail-slap'
      return {
        state: buildSnapshot(now),
        preferredActions: ['用鲸鱼尾巴拍打屏幕', '用鲸鱼尾巴拍打地面', '玩游戏气急败坏', '原地敲击桌面互动'],
        bubbleText: reasonBubble,
        triggerTailSlapFx: true,
        rushScale: 1.22,
      }
    }
    phase = 'sulking'
    return {
      state: buildSnapshot(now),
      preferredActions: ['玩游戏气急败坏', '原地敲击桌面互动', '点击回应-傲娇生气'],
      bubbleText: '哼！不理你了，背过去生闷气！（摸摸头或喂块冰西瓜才哄得好）',
      reverseFacing: true,
    }
  }

  return {
    snapshot() {
      const now = clock()
      decayTo(now)
      return buildSnapshot(now)
    },

    isUpset() {
      const now = clock()
      decayTo(now)
      return phase === 'warn' || phase === 'protest' || phase === 'tail-slap' || phase === 'sulking'
    },

    syncCompanion(companion) {
      const now = clock()
      decayTo(now)
      if (companion !== undefined) {
        if (companion.petName?.trim()) petName = companion.petName.trim()
        const remoteSleep = companion.vitals?.sleepiness
        const restingBoost = companion.resting === 'sleep' ? 0.85 : companion.resting === 'nap' ? 0.68 : undefined
        if (remoteSleep !== undefined && Number.isFinite(remoteSleep)) {
          baseSleepiness = clamp01(restingBoost === undefined ? remoteSleep : Math.max(remoteSleep, restingBoost))
        } else if (restingBoost !== undefined) {
          baseSleepiness = restingBoost
        }
        const anger = companion.anger ?? 0
        const thirst = companion.vitals?.thirst ?? 0
        const hunger = companion.vitals?.hunger ?? 0
        basePatience = clamp01(BASE_PATIENCE - anger * 0.35 - Math.max(0, thirst - 0.5) * 0.2 - Math.max(0, hunger - 0.5) * 0.15)
        sleepiness = clamp01(sleepiness * 0.6 + baseSleepiness * 0.4)
      }
      return buildSnapshot(now)
    },

    onPoke(context) {
      const now = clock()
      decayTo(now)
      pokeTimestamps.push(now)
      const count = prunePokes(now)
      const lateOrNap = context?.lateOrNap === true || sleepiness >= 0.68

      // 已经在背身赌气时继续戳：若耐心跌破阈值且冷却已过可再次甩尾，否则维持背身抗议
      if (phase === 'sulking') {
        patience = clamp01(patience - 0.08)
        if (patience < 0.14 && now - lastTailSlapAt >= tailSlapCooldownMs) {
          return triggerOrFallbackTailSlap(now, '都背过身了还戳！吃我一记巨鲸甩尾拍脸——啪！！')
        }
        const sulkLine = lineCursor++ % 2 === 0
          ? '哼，戳也没用，哄不好了……除非轻轻摸头或者喂冰西瓜！'
          : `${resolveName()}赌气中，才不转过来理你呢！`
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-傲娇生气', '原地敲击桌面互动'],
          bubbleText: sulkLine,
          reverseFacing: true,
        }
      }

      const drain = count >= 6 ? 0.18 : count >= 4 ? 0.16 : (lateOrNap ? 0.12 : 0.08)
      patience = clamp01(patience - drain)
      mischief = clamp01(mischief + 0.05)

      // L3：连戳第 6 下或耐心耗穿 (< 0.18) → 转身巨尾拍屏 + 电脑全屏碎裂 FX
      if (count >= 6 || patience < 0.18) {
        return triggerOrFallbackTailSlap(now, `忍无可忍啦！吃${resolveName()}一记巨尾拍屏——啪！！`)
      }

      // L2：6s 内连戳 >= 5 次，或深夜/午睡强戳 (>= 3 次)
      if (count >= 5 || (lateOrNap && count >= 3)) {
        phase = 'protest'
        const protestLine = lateOrNap
          ? '困得眼睛都睁不开啦还猛戳！敲敲屏幕抗议！！'
          : `喂喂！连戳这么多次，${resolveName()}要敲桌子抗议啦！`
        return {
          state: buildSnapshot(now),
          preferredActions: ['原地敲击桌面互动', '玩游戏气急败坏', '点击回应-傲娇生气'],
          bubbleText: protestLine,
        }
      }

      // L1：6s 内连戳 >= 4 次
      if (count >= 4 || phase === 'warn' || phase === 'protest') {
        if (phase === 'normal' || phase === 'groggy') phase = 'warn'
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-傲娇生气'],
          bubbleText: lineCursor++ % 2 === 0 ? '唔！别老戳我脑门啦，再戳真生气咯！' : '哼，手欠戳鱼是要付出代价的！',
        }
      }

      return {
        state: buildSnapshot(now),
        preferredActions: [],
      }
    },

    onWallImpact(speed) {
      const now = clock()
      decayTo(now)
      if (!Number.isFinite(speed) || speed < 650) {
        return { state: buildSnapshot(now), preferredActions: [] }
      }
      patience = clamp01(patience - 0.15)
      if (patience < 0.18) {
        return triggerOrFallbackTailSlap(now, '居然把我甩墙上！看招，大鲸鱼尾巴拍脸——啪！！')
      }
      if (phase === 'normal' || phase === 'groggy') phase = 'warn'
      return {
        state: buildSnapshot(now),
        preferredActions: ['点击回应-傲娇生气'],
        bubbleText: '呜哇，撞得尾巴都麻啦！轻点甩嘛！',
      }
    },

    onSoftSleepWakePoke() {
      const now = clock()
      decayTo(now)
      phase = 'groggy'
      sleepiness = clamp01(Math.max(sleepiness, 0.58))
      patience = clamp01(patience - 0.06)
      return {
        state: buildSnapshot(now),
        preferredActions: ['打瞌睡被惊醒'],
        followUpAction: '超大伸懒腰',
        bubbleText: '唔噫？！吓一跳……呼——先让我伸个超大懒腰醒醒神~',
      }
    },

    completeGroggyStretch() {
      const now = clock()
      decayTo(now)
      if (phase === 'groggy') {
        phase = 'normal'
        sleepiness = clamp01(sleepiness - 0.22)
      }
      return buildSnapshot(now)
    },

    enterSulkingAfterTailSlap() {
      const now = clock()
      decayTo(now)
      phase = 'sulking'
      return buildSnapshot(now)
    },

    onGesture(kind) {
      const now = clock()
      decayTo(now)
      if (kind === 'petting' || kind === 'soothe') {
        const wasUpset = phase === 'sulking' || phase === 'tail-slap' || phase === 'protest' || phase === 'warn'
        pokeTimestamps.length = 0
        patience = clamp01(patience + (wasUpset ? 0.44 : 0.24))
        affection = clamp01(affection + 0.14)
        mischief = clamp01(mischief - 0.06)
        phase = 'normal'
        const bubbleText = wasUpset
          ? '呜……看在你这么温柔顺毛的份上，这次就原谅你啦~'
          : (lineCursor++ % 2 === 0 ? '呼噜噜~ 头顶顺毛最舒服啦' : '被温柔摸摸头了，尾巴尖都在开心晃~')
        return {
          state: buildSnapshot(now),
          preferredActions: wasUpset
            ? ['点击回应-害羞惊讶', '点击回应-挠痒咯咯笑']
            : ['点击回应-挠痒咯咯笑', '点击回应-害羞惊讶'],
          bubbleText,
          heartPulse: true,
          reverseFacing: false,
        }
      }
      if (kind === 'tickle') {
        if (phase === 'sulking') {
          patience = clamp01(patience + 0.18)
          if (patience >= 0.48) {
            phase = 'normal'
            pokeTimestamps.length = 0
            return {
              state: buildSnapshot(now),
              preferredActions: ['点击回应-挠痒咯咯笑'],
              bubbleText: '噗哈哈犯规！生闷气的时候不许偷挠肚皮啦~',
              heartPulse: true,
              reverseFacing: false,
            }
          }
          return {
            state: buildSnapshot(now),
            preferredActions: ['点击回应-傲娇生气', '点击回应-挠痒咯咯笑'],
            bubbleText: '唔……别以为挠肚皮就能蒙混过关！再多哄哄才勉强原谅你~',
            reverseFacing: true,
          }
        }
        affection = clamp01(affection + 0.08)
        mischief = clamp01(mischief + 0.1)
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-挠痒咯咯笑', '点击回应-开心跃动'],
          bubbleText: '噗哈哈，别挠小肚皮啦好痒呀~',
          heartPulse: true,
        }
      }
      return this.onPoke()
    },

    onFeeding(treat) {
      const now = clock()
      decayTo(now)
      const wasUpset = phase === 'sulking' || phase === 'tail-slap' || phase === 'protest' || phase === 'warn'
      pokeTimestamps.length = 0
      if (treat === 'drink') {
        patience = clamp01(patience + 0.52)
        affection = clamp01(affection + 0.16)
        phase = 'normal'
        return {
          state: buildSnapshot(now),
          preferredActions: ['吃西瓜', '吃冰淇淋融化', '点击回应-害羞惊讶'],
          bubbleText: wasUpset
            ? '嗷呜~ 冰冰甜甜的西瓜一下子消火啦，跟你和好咯！'
            : '咔嚓咔嚓~ 冰镇大西瓜超解渴！',
          heartPulse: true,
          reverseFacing: false,
          ...(wasUpset ? { followUpAction: '点击回应-害羞惊讶' } : {}),
        }
      }
      if (treat === 'token') {
        patience = clamp01(patience + 0.48)
        affection = clamp01(affection + 0.18)
        mischief = clamp01(mischief + 0.08)
        phase = 'normal'
        return {
          state: buildSnapshot(now),
          preferredActions: ['吃Token', '点击回应-挠痒咯咯笑'],
          bubbleText: wasUpset
            ? '哇是亮晶晶的 Token！勉强被你贿赂成功啦~'
            : '嚼嚼嚼~ 满嘴上下文香气，算力满满！',
          heartPulse: true,
          reverseFacing: false,
          ...(wasUpset ? { followUpAction: '点击回应-挠痒咯咯笑' } : {}),
        }
      }
      patience = clamp01(patience + 0.3)
      affection = clamp01(affection + 0.1)
      if (patience >= 0.45) phase = 'normal'
      return {
        state: buildSnapshot(now),
        preferredActions: ['吃饭·碗饭', '吃饭团', '吃白饭'],
        bubbleText: wasUpset && phase === 'normal'
          ? '吃饱饱就不气啦，元气恢复中~'
          : '大口干饭香喷喷，元气恢复中~',
        heartPulse: wasUpset && phase === 'normal',
        reverseFacing: phase === 'sulking',
      }
    },

    onChatAffect(mood, intensity) {
      const now = clock()
      decayTo(now)
      const clampedIntensity = clamp01(intensity)
      if (mood === 'angry') {
        patience = clamp01(patience - 0.25 * Math.max(0.4, clampedIntensity))
        if (clampedIntensity >= 0.72 || patience < 0.18) {
          return triggerOrFallbackTailSlap(now, '哼！！说得我都炸毛了，看尾巴——啪！！')
        }
        phase = 'protest'
        return {
          state: buildSnapshot(now),
          preferredActions: ['原地敲击桌面互动', '点击回应-傲娇生气'],
        }
      }
      if (mood === 'tsundere') {
        mischief = clamp01(mischief + 0.1 * clampedIntensity)
        if (phase === 'normal') phase = 'warn'
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-傲娇生气', '点击回应-害羞惊讶'],
        }
      }
      if (mood === 'happy') {
        affection = clamp01(affection + 0.12 * clampedIntensity)
        patience = clamp01(patience + 0.15 * clampedIntensity)
        if (phase !== 'tail-slap' && (phase !== 'sulking' || clampedIntensity >= 0.7)) phase = 'normal'
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-开心跃动', '工作状态-雀跃庆祝', '轻快摇摆舞'],
          heartPulse: clampedIntensity >= 0.55,
          reverseFacing: phase === 'sulking',
        }
      }
      if (mood === 'shy') {
        affection = clamp01(affection + 0.1 * clampedIntensity)
        if (phase === 'warn' || phase === 'protest') phase = 'normal'
        return {
          state: buildSnapshot(now),
          preferredActions: ['点击回应-害羞惊讶', '点击回应-挠痒咯咯笑'],
          heartPulse: true,
        }
      }
      if (mood === 'curious') {
        mischief = clamp01(mischief + 0.06 * clampedIntensity)
        return {
          state: buildSnapshot(now),
          preferredActions: ['东张西望', '工作状态-思考冒泡'],
        }
      }
      return {
        state: buildSnapshot(now),
        preferredActions: [],
      }
    },
  }
}
