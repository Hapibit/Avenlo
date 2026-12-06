/**
 * Tactile reaction copy, non-repeating head-stroke clip rotation, and <100ms TTS barge-in helper
 * extracted from `pet-document.ts`.
 */
import type { PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import { pickNonRepeating } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'

export const TAP_BUBBLE_LINES = [
  '嗯哼～找我玩呀？',
  '在呢在呢，随时听你说！',
  '嘿嘿，手心暖暖的～',
  '尾巴都要摇起来啦～',
  '被你戳了一下，精神瞬间回来啦～',
  '要一起聊两句吗？',
  '刚想偷个小懒就被你抓包啦！',
  '点点我就可以语音或打字聊哦～',
] as const

export const DOCK_ACTION_LINES = [
  '换个姿势伸展一下～',
  '看我新摆的动作！',
  '活动活动尾巴更精神～',
  '这个姿势怎么样，帅不帅呀？',
] as const

export const PETTING_LINES = [
  '嘿嘿，好痒呀~',
  '被摸摸头了好安心',
  '呼噜噜～手心暖呼呼的真舒服',
  '再多摸两下，尾巴尖都要翘起来啦～',
  '贴贴！今天也元气满满～',
  '软乎乎地靠一会儿～',
] as const

export const HEAD_PAT_LINES = [
  '嘿嘿，摸头充电成功～',
  '乖乖抬头等你夸夸！',
  '被轻轻拍脑袋好治愈呀～',
  '嗯哼～今天也很努力哦！',
] as const

const HEAD_STROKE_CLIP_NAMES = [
  '点击回应-挠痒咯咯笑',
  '点击回应-害羞惊讶',
  '点击回应-开心跃动',
  '点击回应-元气挥手',
] as const

const LATE_NIGHT_TAP_LINES = [
  '都这么晚了呀，注意保护眼睛哦～',
  '深夜档还在并肩作战？累了就戳戳我喘口气～',
  '这么晚还没休息，记得喝口温水慢慢收尾～',
] as const

const SLEEPY_TAP_LINES = [
  '唔……好困好困，轻轻蹭蹭你～',
  '迷糊中……你忙完这阵我们一起打个盹吧～',
  '打个小哈欠～有事叫我我马上精神！',
] as const

const HUNGRY_TAP_LINES = [
  '肚子有点咕噜噜啦……有没有小零食投喂呀？',
  '忙归忙，别忘了按时吃口热饭哦～',
  '嘴馋了嘴馋了，投喂颗零食能立刻回血！',
] as const

const WARM_TAP_LINES = [
  '今天被照顾得好开心，一直在旁边陪着你呢～',
  '心情暖洋洋的～想聊点什么我都接着！',
  '贴贴你！感觉干什么都更有动力啦～',
] as const

export interface PetTactileContext {
  readonly hour?: number | undefined
  readonly energy?: number | undefined
  readonly warmth?: number | undefined
  readonly hunger?: number | undefined
  readonly sleepiness?: number | undefined
  readonly anger?: number | undefined
  readonly resting?: 'awake' | 'nap' | 'sleep' | undefined
}

export interface PetActionReactionCue {
  readonly line: string
  readonly emote: 'note' | 'sparkle' | 'zzz'
}

export interface PetTactileReactionHelper {
  readonly nextTapLine: (nowMs: number, interactiveLocked: boolean, context?: PetTactileContext) => string | undefined
  readonly nextHeadPatLine: (nowMs: number, interactiveLocked: boolean, context?: PetTactileContext) => string | undefined
  readonly nextBusyTapLine: (nowMs: number, interactiveLocked: boolean, task: string | null) => string | undefined
  readonly nextPettingLine: (context?: PetTactileContext) => string
  readonly nextDockActionLine: () => string
  readonly describeActionReaction: (actionName: string) => PetActionReactionCue
  readonly chooseHeadStrokeClip: (
    actions: readonly PetActionMeta[],
    preferredNames: readonly string[],
    recentNames: readonly string[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
    rng?: () => number,
  ) => PetActionMeta | undefined
  readonly maybeBargeInSpeaking: (
    isSpeaking: boolean,
    isInVoiceCall: boolean,
    generation: number,
    report: (event: PetDesktopEvent) => void,
  ) => boolean
  readonly reset: () => void
}

export function createPetTactileReactionHelper(): PetTactileReactionHelper {
  let tapCursor = 0
  let headPatCursor = 0
  let busyTapCursor = 0
  let pettingCursor = 0
  let dockActionCursor = 0
  let lastTapBubbleAt = Number.NEGATIVE_INFINITY
  let lastPickedLine = ''

  const pickContextualLine = (
    fallbackPool: readonly string[],
    cursorValue: number,
    context?: PetTactileContext,
  ): string => {
    const candidates: string[] = [...fallbackPool]
    if (context !== undefined) {
      if (context.hour !== undefined && (context.hour >= 23 || context.hour < 5)) {
        candidates.unshift(...LATE_NIGHT_TAP_LINES)
      } else if ((context.sleepiness ?? 0) >= 0.65 || (context.energy ?? 1) <= 0.35 || context.resting === 'nap') {
        candidates.unshift(...SLEEPY_TAP_LINES)
      } else if ((context.hunger ?? 0) >= 0.65) {
        candidates.unshift(...HUNGRY_TAP_LINES)
      } else if ((context.warmth ?? 0) >= 0.72) {
        candidates.unshift(...WARM_TAP_LINES)
      }
    }
    const pool = [...new Set(candidates)]
    let picked = pool[cursorValue % pool.length] ?? fallbackPool[0] ?? ''
    if (picked === lastPickedLine && pool.length > 1) {
      picked = pool[(cursorValue + 1) % pool.length] ?? picked
    }
    lastPickedLine = picked
    return picked
  }

  const nextTapLine = (
    nowMs: number,
    interactiveLocked: boolean,
    context?: PetTactileContext,
  ): string | undefined => {
    if (interactiveLocked || nowMs - lastTapBubbleAt < 1_200) return undefined
    lastTapBubbleAt = nowMs
    return pickContextualLine(TAP_BUBBLE_LINES, tapCursor++, context)
  }

  const nextHeadPatLine = (
    nowMs: number,
    interactiveLocked: boolean,
    _context?: PetTactileContext,
  ): string | undefined => {
    if (interactiveLocked || nowMs - lastTapBubbleAt < 1_200) return undefined
    lastTapBubbleAt = nowMs
    let picked = HEAD_PAT_LINES[headPatCursor++ % HEAD_PAT_LINES.length] ?? HEAD_PAT_LINES[0]
    if (picked === lastPickedLine) {
      picked = HEAD_PAT_LINES[headPatCursor++ % HEAD_PAT_LINES.length] ?? picked
    }
    lastPickedLine = picked
    return picked
  }

  const nextBusyTapLine = (
    nowMs: number,
    interactiveLocked: boolean,
    task: string | null,
  ): string | undefined => {
    if (interactiveLocked || nowMs - lastTapBubbleAt < 1_200) return undefined
    lastTapBubbleAt = nowMs
    const cleanTask = task?.trim() ?? ''
    if (cleanTask.length > 0) {
      const idx = busyTapCursor++ % 2
      return idx === 0
        ? `在呢～正帮你盯「${cleanTask}」，很快就好！`
        : `别急呀，我还在忙「${cleanTask}」呢～`
    }
    const idx = busyTapCursor++ % 2
    return idx === 0 ? '在呢在呢，手头正忙着跑任务，马上收尾！' : '先戳一下打打气，任务跑完就来找你玩～'
  }

  const nextPettingLine = (_context?: PetTactileContext): string => {
    let picked = PETTING_LINES[pettingCursor++ % PETTING_LINES.length] ?? PETTING_LINES[0]
    if (picked === lastPickedLine) {
      picked = PETTING_LINES[pettingCursor++ % PETTING_LINES.length] ?? picked
    }
    lastPickedLine = picked
    return picked
  }

  const nextDockActionLine = (): string => (
    DOCK_ACTION_LINES[dockActionCursor++ % DOCK_ACTION_LINES.length] ?? DOCK_ACTION_LINES[0]
  )

  const describeActionReaction = (actionName: string): PetActionReactionCue => {
    const clean = actionName.trim()
    if (/舞|摇摆|旋转|跃动|庆祝/u.test(clean)) {
      return { line: '来段轻快小舞步，氛围拉满～', emote: 'note' }
    }
    if (/吃|西瓜|冰淇淋|零食|饭|Token/iu.test(clean)) {
      return { line: '偷偷开个小灶补充能量～', emote: 'sparkle' }
    }
    if (/睡|哈欠|小憩|懒腰|瞌睡/u.test(clean)) {
      return { line: '伸个大懒腰放松一下肩膀～', emote: 'zzz' }
    }
    if (/烟花|花|礼物|泡泡/u.test(clean)) {
      return { line: '锵锵！给你放个小彩蛋～', emote: 'sparkle' }
    }
    if (/猫|动物|哼歌/u.test(clean)) {
      return { line: '哼着小曲儿摸鱼最惬意啦～', emote: 'note' }
    }
    if (/思考|记录|张望|碎碎念/u.test(clean)) {
      return { line: '让我东张西望琢磨点新点子～', emote: 'sparkle' }
    }
    return { line: nextDockActionLine(), emote: 'note' }
  }

  const chooseHeadStrokeClip = (
    actions: readonly PetActionMeta[],
    preferredNames: readonly string[],
    recentNames: readonly string[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
    rng: () => number = Math.random,
  ): PetActionMeta | undefined => {
    const mergedNames = [...new Set([...preferredNames, ...HEAD_STROKE_CLIP_NAMES])]
    const pool = mergedNames
      .map(name => actions.find(
        action => action.name === name && !failedLocals.has(action.name) && (facing === 'left' || action.noMirror !== true),
      ))
      .filter((item): item is PetActionMeta => item !== undefined)
    return pickNonRepeating(pool, recentNames, rng)
  }

  const maybeBargeInSpeaking = (
    isSpeaking: boolean,
    isInVoiceCall: boolean,
    generation: number,
    report: (event: PetDesktopEvent) => void,
  ): boolean => {
    if (!isSpeaking || isInVoiceCall || generation <= 0) return false
    report({ type: 'stop-request', generation })
    return true
  }

  const reset = (): void => {
    lastTapBubbleAt = Number.NEGATIVE_INFINITY
  }

  return {
    nextTapLine,
    nextHeadPatLine,
    nextBusyTapLine,
    nextPettingLine,
    nextDockActionLine,
    describeActionReaction,
    chooseHeadStrokeClip,
    maybeBargeInSpeaking,
    reset,
  }
}
