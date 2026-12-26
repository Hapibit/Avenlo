/**
 * 网页端桌宠互动台词与动作串联辅助，与桌面端 `pet-tactile-reactions.ts` / `pet-affect.ts` 保持一致体验。
 */
import type { PetFeedingTreat } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import { pickNonRepeating } from './schedule.ts'

const WEB_TAP_BUBBLE_LINES = [
  '嗯哼～找我玩呀？',
  '在呢在呢，随时听你说！',
  '嘿嘿，手心暖暖的～',
  '尾巴都要摇起来啦～',
  '被你戳了一下，精神瞬间回来啦～',
  '要一起聊两句吗？',
  '刚想偷个小懒就被你抓包啦！',
  '点点我就可以语音或打字聊哦～',
] as const

const WEB_HEAD_PAT_LINES = [
  '嘿嘿，摸头充电成功～',
  '乖乖抬头等你夸夸！',
  '被轻轻拍脑袋好治愈呀～',
  '嗯哼～今天也很努力哦！',
] as const

const WEB_PETTING_LINES = [
  '嘿嘿，好痒呀~',
  '被摸摸头了好安心',
  '呼噜噜～手心暖呼呼的真舒服',
  '再多摸两下，尾巴尖都要翘起来啦～',
  '贴贴！今天也元气满满～',
  '软乎乎地靠一会儿～',
] as const

/** 挠小肚皮时的固定气泡台词。 */
export const WEB_TICKLE_LINE = '噗哈哈，别挠小肚皮啦好痒呀～'

const WEB_PROTEST_LINES = [
  '唔！别老戳我脑门啦，再戳真生气咯！',
  '哼，手欠戳鱼是要付出代价的！',
  '喂喂！连戳这么多次，大肥鱼要敲桌子抗议啦！',
] as const

const WEB_DOCK_ACTION_LINES = [
  '换个姿势伸展一下～',
  '看我新摆的动作！',
  '活动活动尾巴更精神～',
  '这个姿势怎么样，帅不帅呀？',
] as const

/** 进入休眠状态时的气泡台词。 */
export const WEB_SLEEP_START_LINE = '先眯一会儿，有事随时戳醒我～'
/** 从休眠唤醒时的气泡台词。 */
export const WEB_WAKE_LINE = '伸个大懒腰～精神回来啦！'

/** 按投喂零食种类索引的互动气泡台词。 */
export const WEB_FEED_TREAT_LINES: Readonly<Record<PetFeedingTreat, string>> = {
  meal: '大口干饭香喷喷，元气恢复中～',
  drink: '咔嚓咔嚓～ 冰镇大西瓜超解渴！',
  token: '嚼嚼嚼～ 满嘴上下文香气，算力满满！',
}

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

const HEAD_PAT_CLIP_NAMES = [
  '点击回应-害羞惊讶',
  '点击回应-开心跃动',
  '点击回应-挠痒咯咯笑',
  '点击回应-元气挥手',
] as const

const FEED_FOLLOW_UP_NAMES: Readonly<Record<PetFeedingTreat, readonly string[]>> = {
  meal: ['点击回应-开心跃动', '点击回应-元气挥手'],
  drink: ['点击回应-害羞惊讶', '点击回应-开心跃动'],
  token: ['点击回应-挠痒咯咯笑', '点击回应-开心跃动'],
}

/** 网页端桌宠点击/摸头上下文状态。 */
export interface WebPetReactionContext {
  readonly hour?: number | undefined
  readonly energy?: number | undefined
  readonly warmth?: number | undefined
  readonly hunger?: number | undefined
  readonly sleepiness?: number | undefined
  readonly resting?: 'awake' | 'nap' | 'sleep' | undefined
}

/** 网页端桌宠互动台词与动作挑选器。 */
export interface WebPetReactionHelper {
  readonly nextTapLine: (nowMs: number, context?: WebPetReactionContext) => string | undefined
  readonly nextHeadPatLine: (nowMs: number) => string | undefined
  readonly nextPettingLine: () => string
  readonly nextProtestLine: () => string
  readonly describeActionLine: (actionName: string) => string
  readonly pickClipByNames: (
    actions: readonly PetActionMeta[],
    names: readonly string[],
    recentNames: readonly string[],
    facing: 'left' | 'right',
  ) => PetActionMeta | undefined
  readonly pickHeadPatClip: (
    actions: readonly PetActionMeta[],
    recentNames: readonly string[],
    facing: 'left' | 'right',
  ) => PetActionMeta | undefined
  readonly pickFeedFollowUpClip: (
    actions: readonly PetActionMeta[],
    treat: PetFeedingTreat,
    facing: 'left' | 'right',
  ) => PetActionMeta | undefined
  readonly reset: () => void
}

/**
 * 判断外观目录是否包含三格小食盘细分动作（碗饭 / 冰西瓜 / Token）。
 * @param actions - 外观动作目录列表。
 * @returns 是否包含三格细分投喂动作。
 */
export function hasMultiTreatCatalog(actions: readonly PetActionMeta[]): boolean {
  return actions.some(action => /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name))
}

/**
 * 判断外观目录是否包含完整触碰情绪回应片段（挠痒 / 傲娇生气 / 甩尾拍屏）。
 * @param actions - 外观动作目录列表。
 * @returns 是否包含完整触碰情绪回应动作。
 */
export function hasRichAffectCatalog(actions: readonly PetActionMeta[]): boolean {
  return actions.some(
    action => action.name === '点击回应-傲娇生气'
      || action.name === '用鲸鱼尾巴拍打屏幕'
      || action.name === '用鲸鱼尾巴拍打地面'
      || action.name === '点击回应-挠痒咯咯笑',
  )
}

/**
 * 创建网页端桌宠互动台词与动作挑选器。
 * @returns 带去重游标与节流状态的互动辅助实例。
 */
export function createWebPetReactionHelper(): WebPetReactionHelper {
  let tapCursor = 0
  let headPatCursor = 0
  let pettingCursor = 0
  let protestCursor = 0
  let dockActionCursor = 0
  let lastTapBubbleAt = Number.NEGATIVE_INFINITY
  let lastPickedLine = ''

  const pickNonRepeatingLine = (pool: readonly string[], index: number): string => {
    let picked = pool[index % pool.length] ?? pool[0] ?? ''
    if (picked === lastPickedLine && pool.length > 1) {
      picked = pool[(index + 1) % pool.length] ?? picked
    }
    lastPickedLine = picked
    return picked
  }

  const nextTapLine = (nowMs: number, context?: WebPetReactionContext): string | undefined => {
    if (nowMs - lastTapBubbleAt < 1_000) return undefined
    lastTapBubbleAt = nowMs
    const candidates: string[] = [...WEB_TAP_BUBBLE_LINES]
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
    return pickNonRepeatingLine([...new Set(candidates)], tapCursor++)
  }

  const nextHeadPatLine = (nowMs: number): string | undefined => {
    if (nowMs - lastTapBubbleAt < 1_000) return undefined
    lastTapBubbleAt = nowMs
    return pickNonRepeatingLine(WEB_HEAD_PAT_LINES, headPatCursor++)
  }

  const nextPettingLine = (): string => pickNonRepeatingLine(WEB_PETTING_LINES, pettingCursor++)

  const nextProtestLine = (): string => pickNonRepeatingLine(WEB_PROTEST_LINES, protestCursor++)

  const describeActionLine = (actionName: string): string => {
    const clean = actionName.trim()
    if (/舞|摇摆|旋转|跃动|庆祝/u.test(clean)) return '来段轻快小舞步，氛围拉满～'
    if (/吃|西瓜|冰淇淋|零食|饭|Token/iu.test(clean)) return '偷偷开个小灶补充能量～'
    if (/睡|哈欠|小憩|懒腰|瞌睡/u.test(clean)) return '伸个大懒腰放松一下肩膀～'
    if (/烟花|花|礼物|泡泡/u.test(clean)) return '锵锵！给你放个小彩蛋～'
    if (/猫|动物|哼歌/u.test(clean)) return '哼着小曲儿摸鱼最惬意啦～'
    if (/思考|记录|张望|碎碎念/u.test(clean)) return '让我东张西望琢磨点新点子～'
    return pickNonRepeatingLine(WEB_DOCK_ACTION_LINES, dockActionCursor++)
  }

  const pickClipByNames = (
    actions: readonly PetActionMeta[],
    names: readonly string[],
    recentNames: readonly string[],
    facing: 'left' | 'right',
  ): PetActionMeta | undefined => {
    const pool = names
      .map(name => actions.find(action => action.name === name && (facing === 'left' || action.noMirror !== true)))
      .filter((item): item is PetActionMeta => item !== undefined)
    return pickNonRepeating(pool, recentNames, Math.random)
  }

  const pickHeadPatClip = (
    actions: readonly PetActionMeta[],
    recentNames: readonly string[],
    facing: 'left' | 'right',
  ): PetActionMeta | undefined => pickClipByNames(actions, HEAD_PAT_CLIP_NAMES, recentNames, facing)

  const pickFeedFollowUpClip = (
    actions: readonly PetActionMeta[],
    treat: PetFeedingTreat,
    facing: 'left' | 'right',
  ): PetActionMeta | undefined => pickClipByNames(actions, FEED_FOLLOW_UP_NAMES[treat], [], facing)

  const reset = (): void => {
    lastTapBubbleAt = Number.NEGATIVE_INFINITY
  }

  return {
    nextTapLine,
    nextHeadPatLine,
    nextPettingLine,
    nextProtestLine,
    describeActionLine,
    pickClipByNames,
    pickHeadPatClip,
    pickFeedFollowUpClip,
    reset,
  }
}
