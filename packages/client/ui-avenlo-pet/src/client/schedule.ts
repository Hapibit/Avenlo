/** 机械动作调度：只按配置权重和当前状态选下一段，不做语义、人格或模型请求。 */
import type { PetChatAffectMood, PetFeedingTreat, PetNoticeActionHint } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetActionMeta, PetActionPool, PetCompanionState, PetMovement, PetSchedulerConfig, PetSleepPhase,
} from '@deepseek-ai/dsh-avenlo-pet/types'

/** 调度只看当前朝向、上一动作、固定模式和睡眠阶段。 */
export interface PetScheduleState {
  facing: 'left' | 'right'
  lastAction?: string
  fixed: boolean
  sleeping: boolean
  sleepPhase?: PetSleepPhase
}

/** 一条可直接交给播放器的机械调度结果。 */
export type PetScheduleDecision =
  | { kind: 'idle'; action: PetActionMeta; loop: true }
  | { kind: 'turn'; action: PetActionMeta; flipFacing: true }
  | { kind: 'move'; action: PetActionMeta; movement: PetMovement }
  | { kind: 'action'; action: PetActionMeta }
  | { kind: 'none' }

const idle = (actions: readonly PetActionMeta[]): PetActionMeta | undefined => actions.find(action => action.pool === 'idle')

function pick<T>(items: readonly T[], current: string | undefined, rng: () => number, name: (item: T) => string): T | undefined {
  const pool = items.length > 1 && current !== undefined ? items.filter(item => name(item) !== current) : items
  if (pool.length === 0) return items[0]
  return pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))]
}

/**
 * Pick an action while avoiding recently played names (`recentNames`) when alternatives exist,
 * preventing repetitive back-to-back clip replays.
 * @param items - Candidate action items with a `name` property.
 * @param recentNames - Recently played action names to deprioritize.
 * @param rng - Random source returning a number in `[0, 1)`.
 * @returns Selected item, or `undefined` when `items` is empty.
 */
export function pickNonRepeating<T extends { readonly name: string }>(
  items: readonly T[],
  recentNames: readonly string[],
  rng: () => number,
): T | undefined {
  if (items.length === 0) return undefined
  if (items.length === 1 || recentNames.length === 0) {
    return items[Math.min(items.length - 1, Math.floor(rng() * items.length))]
  }
  const excluded = new Set(recentNames)
  const fresh = items.filter(item => !excluded.has(item.name))
  if (fresh.length > 0) {
    return fresh[Math.min(fresh.length - 1, Math.floor(rng() * fresh.length))]
  }
  const latest = recentNames[recentNames.length - 1]
  const notLatest = latest === undefined ? items : items.filter(item => item.name !== latest)
  const pool = notLatest.length > 0 ? notLatest : items
  return pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))]
}

function weightedPick(entries: readonly [string, number][], rng: () => number): string | undefined {
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0)
  if (!(total > 0)) return undefined
  let point = rng() * total
  for (const [name, weight] of entries) {
    if (point < weight) return name
    point -= weight
  }
  return entries[entries.length - 1]?.[0]
}

function categoryRoll(actions: readonly PetActionMeta[], config: PetSchedulerConfig, facing: PetScheduleState['facing'], current: string | undefined, rng: () => number): PetActionMeta | undefined {
  const categories = new Map<string, { weight: number; actions: PetActionMeta[] }>()
  for (const action of actions) {
    if (action.pool !== 'category' || action.category === undefined) continue
    const entry = categories.get(action.category) ?? { weight: config.categories[action.category] ?? 10, actions: [] }
    entry.actions.push(action)
    categories.set(action.category, entry)
  }
  const eligible = [...categories.entries()].filter(([, entry]) =>
    facing === 'left' || entry.actions.some(action => action.noMirror !== true))
  // 原件：全部被 noMirror 排除时回退全部分类，而不是退回 idle。
  const candidates = eligible.length > 0 ? eligible : [...categories.entries()]
  const name = weightedPick(candidates.map(([category, entry]) => [category, entry.weight]), rng)
  if (name === undefined) return undefined
  const pool = categories.get(name)?.actions.filter(action => facing === 'left' || action.noMirror !== true) ?? []
  if (sleepyModulatedConfigs.has(config)) {
    return pickSleepyWeightedAction(pool, current, rng)
  }
  return pick(pool, current, rng, action => action.name)
}

/**
 * 按配置选下一段；固定模式将转向和移动的权重计入待机。
 * @param actions 当前形象完整机械目录。
 * @param config 顶层/分类权重。
 * @param state 当前朝向、上一动作与模式。
 * @param rng 0..1 随机源，测试可注入确定序列。
 * @returns 下一段；没有可用动作时 none。
 */
export function chooseNext(
  actions: readonly PetActionMeta[], config: PetSchedulerConfig, state: PetScheduleState, rng: () => number,
): PetScheduleDecision {
  const idleAction = idle(actions)
  const turns = actions.filter(action => action.pool === 'turn')
  const moves = actions.filter(action => action.pool === 'move')
  const hasCategories = actions.some(action => action.pool === 'category')
  const turnWeight = !state.fixed && turns.length > 0 ? config.top.turn : 0
  const moveWeight = !state.fixed && moves.length > 0 ? config.top.move : 0
  const idleWeight = config.top.idle + config.top.turn - turnWeight + config.top.move - moveWeight
  const total = idleWeight + turnWeight + moveWeight + (hasCategories ? (config.action ?? 80) : 0)
  if (total <= 0) return idleAction ? { kind: 'idle', action: idleAction, loop: true } : { kind: 'none' }
  const roll = rng() * total
  if (roll < idleWeight && idleAction) return { kind: 'idle', action: idleAction, loop: true }
  let cursor = idleWeight
  if (roll >= cursor && roll < cursor + turnWeight) {
    const action = pick(turns, state.lastAction, rng, row => row.name)
    if (action) return { kind: 'turn', action, flipFacing: true }
  }
  cursor += turnWeight
  if (roll >= cursor && roll < cursor + moveWeight) {
    const action = pick(moves, state.lastAction, rng, row => row.name)
    if (action?.movement) return { kind: 'move', action, movement: action.movement }
    if (action) return { kind: 'action', action }
  }
  const action = categoryRoll(actions, config, state.facing, state.lastAction, rng)
  if (action) return { kind: 'action', action }
  return idleAction ? { kind: 'idle', action: idleAction, loop: true } : { kind: 'none' }
}

/**
 * 点击回应优先避开最近刚播放过的动作，避免连续重复抽中同一段。
 * @param actions Available actions or callbacks supplied by the caller.
 * @param rng Source of random values used for action selection.
 * @param recentNames Optional recent clip names to exclude when alternatives exist.
 * @returns The selected click action, if a candidate is available.
 */
export function chooseClick(
  actions: readonly PetActionMeta[],
  rng: () => number,
  recentNames: readonly string[] = [],
): PetActionMeta | undefined {
  const clicks = actions.filter(action => action.pool === 'click')
  const friendly = clicks.filter(action => action.name !== '点击回应-傲娇生气')
  return pickNonRepeating(friendly.length > 0 ? friendly : clicks, recentNames, rng)
}

/**
 * 拖拽反馈优先专用动作，没有时退回第一个动作。
 * @param actions Available actions or callbacks supplied by the caller.
 * @returns The selected drag action, if a candidate is available.
 */
export function chooseDrag(actions: readonly PetActionMeta[]): PetActionMeta | undefined {
  return actions.find(action => action.pool === 'drag') ?? actions.find(action => action.pool === 'turn')
}

/**
 * 睡眠三段各自从同阶段候选中随机；缺段时返回 undefined，由调用方保留当前状态。
 * @param actions Available actions or callbacks supplied by the caller.
 * @param phase Current phase of the playback or transition.
 * @param rng Source of random values used for action selection.
 * @returns The selected sleep action, if a candidate is available.
 */
export function chooseSleep(actions: readonly PetActionMeta[], phase: PetSleepPhase, rng: () => number): PetActionMeta | undefined {
  const pool = actions.filter(action => action.pool === 'sleep' && action.sleepPhase === phase)
  return pick(pool, undefined, rng, action => action.name)
}

/**
 * 任务/事件动作按事件类别和档位取候选，档内避开当前。
 * @param actions Available actions or callbacks supplied by the caller.
 * @param category Action or display category to consider.
 * @param current Authoritative state before the requested change.
 * @param rng Source of random values used for action selection.
 * @returns The selected action for the event, if a candidate is available.
 */
export function chooseEvent(
  actions: readonly PetActionMeta[], category: string, current: string | undefined, rng: () => number,
): PetActionMeta | undefined {
  const pool = actions.filter(action => action.pool === 'event' && action.category === category)
  return pick(pool, current, rng, action => action.name)
}

/**
 * 动作池是否包含某类，供菜单隐藏空组。
 * @param actions Available actions or callbacks supplied by the caller.
 * @param pool Configured pool of actions to consider.
 * @returns Whether the requested action pool is present in the catalog.
 */
export function hasPool(actions: readonly PetActionMeta[], pool: PetActionPool): boolean {
  return actions.some(action => action.pool === pool)
}

const SLEEPY_CATEGORY_RE = /sleep|rest|yawn|drowsy|nap|stretch|困|睡|小憩|沉眠|哈欠|打盹|瞌睡|懒腰|休息|发呆/iu
const HUNGRY_CATEGORY_RE = /food|eat|hungry|snack|baifan|饭|吃|饿|觅食|零食|餐|茶|饮/iu
const LIVELY_CATEGORY_RE = /happy|cheer|play|dance|wave|玩|耍|舞|开心|撒娇|互动|雀跃|欢/iu
const FEEDING_EATING_RE = /^(?!.*期待).*(?:吃|饭|食|饮|茶|餐|糕|面|果)|eat|meal|snack|drink/iu
const FEEDING_FOOD_RE = /吃|饭|食|饮|茶|餐|糕|面|果|eat|meal|snack|drink/iu
const CHEERFUL_REACTION_RE = /雀跃|庆祝|开心|欢|cheer|happy|celebrate/iu
const THINKING_REACTION_RE = /思考|冒泡|碎碎念|好奇|疑惑|think|curious|ponder/iu

const sleepyModulatedConfigs = new WeakSet<PetSchedulerConfig>()

function matchesActionOrCategory(action: PetActionMeta, pattern: RegExp): boolean {
  return pattern.test(action.name) || (action.category !== undefined && pattern.test(action.category))
}

function pickSleepyWeightedAction(
  pool: readonly PetActionMeta[],
  current: string | undefined,
  rng: () => number,
): PetActionMeta | undefined {
  const candidates = pool.length > 1 && current !== undefined
    ? pool.filter(action => action.name !== current)
    : pool
  const activePool = candidates.length > 0 ? candidates : pool
  if (activePool.length === 0) return undefined
  const sleepyMatches = activePool.filter(action => matchesActionOrCategory(action, SLEEPY_CATEGORY_RE))
  if (sleepyMatches.length === 0 || sleepyMatches.length === activePool.length) {
    return activePool[Math.min(activePool.length - 1, Math.floor(rng() * activePool.length))]
  }
  const weighted: [PetActionMeta, number][] = activePool.map(action => [
    action,
    matchesActionOrCategory(action, SLEEPY_CATEGORY_RE) ? 5 : 1,
  ])
  const total = weighted.reduce((sum, [, weight]) => sum + weight, 0)
  let point = rng() * total
  for (const [action, weight] of weighted) {
    if (point < weight) return action
    point -= weight
  }
  return weighted[weighted.length - 1]?.[0]
}

/**
 * 从 `baifan` 动作池中优先筛选真正进食/饮茶类片段（如「吃饭·碗饭」「吃饭团」），仅在无匹配时回退其余 `baifan` 片段（避免默认选中「侧身急躁跑」）。
 * @param actions - 当前形象完整机械目录。
 * @returns 按进食契合度排序后的 `baifan` 动作列表。
 */
export function selectPreferredFeedingActions(actions: readonly PetActionMeta[]): PetActionMeta[] {
  const baifan = actions.filter(action => action.pool === 'baifan')
  if (baifan.length <= 1) return [...baifan]
  const directEat = baifan.filter(action => FEEDING_EATING_RE.test(action.name))
  const relatedFood = baifan.filter(
    action => !FEEDING_EATING_RE.test(action.name) && matchesActionOrCategory(action, FEEDING_FOOD_RE),
  )
  const rest = baifan.filter(
    action => !FEEDING_EATING_RE.test(action.name) && !matchesActionOrCategory(action, FEEDING_FOOD_RE),
  )
  return [...directEat, ...relatedFood, ...rest]
}

const DRINK_PRIMARY_RE = /吃西瓜|吃冰淇淋融化/u
const DRINK_FALLBACK_RE = /西瓜|冰淇淋|饮|茶|水|melon|ice|drink|tea/iu
const TOKEN_PRIMARY_RE = /^吃Token$/iu
const TOKEN_FALLBACK_RE = /Token|零食|糖葫芦|大口吃零食/iu

/**
 * 按三格小食盘细分类型（`meal` 碗饭 / `drink` 冰西瓜解渴 / `token` 彩蛋）挑选最契合的进食片段。
 * `drink` 优先返回 `吃西瓜` / `吃冰淇淋融化`；`token` 优先返回 `吃Token`。
 * @param actions - 当前形象完整机械目录。
 * @param treat - 投喂小食盘类别。
 * @returns 按优先顺序排列的候选进食动作。
 */
export function selectFeedingActionsForTreat(
  actions: readonly PetActionMeta[],
  treat: PetFeedingTreat,
): PetActionMeta[] {
  if (treat === 'drink') {
    const primary = actions.filter(action => DRINK_PRIMARY_RE.test(action.name))
    const secondary = actions.filter(action => !DRINK_PRIMARY_RE.test(action.name) && DRINK_FALLBACK_RE.test(action.name))
    const fallback = selectPreferredFeedingActions(actions).filter(
      action => !DRINK_PRIMARY_RE.test(action.name) && !DRINK_FALLBACK_RE.test(action.name),
    )
    return [...primary, ...secondary, ...fallback]
  }
  if (treat === 'token') {
    const primary = actions.filter(action => TOKEN_PRIMARY_RE.test(action.name))
    const secondary = actions.filter(action => !TOKEN_PRIMARY_RE.test(action.name) && TOKEN_FALLBACK_RE.test(action.name))
    const fallback = selectPreferredFeedingActions(actions).filter(
      action => !TOKEN_PRIMARY_RE.test(action.name) && !TOKEN_FALLBACK_RE.test(action.name),
    )
    return [...primary, ...secondary, ...fallback]
  }
  return selectPreferredFeedingActions(actions)
}

/**
 * 将聊天或语音回复的轻情绪映射为桌宠当前形象可播放的动作。
 * @param actions - 当前形象可用动作列表。
 * @param mood - 0-Token 轻情绪类别。
 * @param intensity - 情绪强度（`0..1`）。
 * @param current - 当前正在播放的动作名称。
 * @param rng - `0..1` 随机源。
 * @param facing - 当前角色朝向，用于避开不可镜像动作。
 * @returns 选中的情绪表现动作；`neutral` 或无候选时返回 `undefined`。
 */
export function chooseChatAffectAction(
  actions: readonly PetActionMeta[],
  mood: PetChatAffectMood,
  intensity: number,
  current: string | undefined,
  rng: () => number,
  facing: PetScheduleState['facing'] = 'left',
): PetActionMeta | undefined {
  if (mood === 'neutral') return undefined
  const mirrorAllowed = (action: PetActionMeta): boolean => facing === 'left' || action.noMirror !== true
  const byExactNames = (names: readonly string[]): PetActionMeta[] => {
    const matched: PetActionMeta[] = []
    for (const name of names) {
      const hit = actions.find(
        action => action.name === name
          && action.role === 'action'
          && action.pool !== 'sleep'
          && action.pool !== 'drag'
          && mirrorAllowed(action),
      )
      if (hit !== undefined) matched.push(hit)
    }
    return matched
  }
  const clickPool = (): PetActionMeta[] => {
    const allowed = actions.filter(mirrorAllowed)
    return allowed.length > 0 ? allowed : [...actions]
  }
  if (mood === 'angry') {
    const preferred = intensity >= 0.72
      ? byExactNames(['用鲸鱼尾巴拍打地面', '玩游戏气急败坏', '原地敲击桌面互动'])
      : byExactNames(['点击回应-傲娇生气', '原地敲击桌面互动', '玩游戏气急败坏'])
    if (preferred.length > 0) return preferred[0]
    return chooseClick(clickPool(), rng)
  }
  if (mood === 'tsundere') {
    const preferred = byExactNames(['点击回应-傲娇生气', '点击回应-害羞惊讶'])
    if (preferred.length > 0) return pick(preferred, current, rng, action => action.name)
    return chooseClick(clickPool(), rng)
  }
  if (mood === 'happy') {
    const preferred = byExactNames(['点击回应-开心跃动', '工作状态-雀跃庆祝', '可爱宅舞', '轻快摇摆舞'])
    if (preferred.length > 0) return pick(preferred, current, rng, action => action.name)
    return chooseExplainReactionAction(actions, 'aha', current, rng, facing)
  }
  if (mood === 'shy') {
    const preferred = byExactNames(['点击回应-害羞惊讶', '点击回应-挠痒咯咯笑'])
    if (preferred.length > 0) return pick(preferred, current, rng, action => action.name)
    return chooseClick(clickPool(), rng)
  }
  const preferred = byExactNames(['工作状态-思考冒泡', '深度思考碎碎念', '东张西望'])
  if (preferred.length > 0) return pick(preferred, current, rng, action => action.name)
  return chooseExplainReactionAction(actions, 'confused', current, rng, facing)
}

const CONTEXTUAL_CUE_CLIPS: Readonly<Record<PetNoticeActionHint, readonly string[]>> = {
  greet: ['点击回应-元气挥手', '女仆屈膝礼仪', '点击回应-开心跃动', '小幅度原地360度旋转展示'],
  care: ['碎碎念-对屏碎碎念', '轻快记录', '点击回应-元气挥手', '悠闲哼歌'],
  tease: ['偷吃零食被抓住', '原地敲击桌面互动', '点击回应-傲娇生气', '鲸鱼吐泡泡特效'],
  think: ['工作状态-思考冒泡', '深度思考碎碎念', '东张西望', '轻快记录'],
  listen: ['东张西望', '工作状态-原地踱步张望', '点击回应-元气挥手'],
  scold: ['用鲸鱼尾巴拍打地面', '点击回应-傲娇生气', '工作状态-垂头叹气冒汗'],
  comfort: ['动物环绕', '撸猫', '凭空生花', '碎碎念-擦桌碎碎念', '点击回应-开心跃动'],
  celebrate: ['工作状态-雀跃庆祝', '优雅女仆舞', '轻快摇摆舞', '拆礼物', '放烟花'],
  sleepy: ['哈欠连天', '原地小憩沉眠', '超大伸懒腰', '打瞌睡被惊醒'],
  hungry: ['期待开饭', '是啊，吃什么', '大口吃零食', '吃饭团', '吃晚餐'],
  thirsty: ['吃西瓜', '吃冰淇淋融化', '摇扇纳凉', '鲸鱼吐泡泡特效'],
}

/**
 * Pick an expressive clip matching a semantic bubble/voice cue (`greet`, `listen`, `think`, etc.)
 * across the 114-asset built-in manifest, with graceful pool/category fallback for custom skins.
 * @param actions - Available action metadata for the active pet appearance.
 * @param cue - Semantic notice action hint to express.
 * @param recentNames - Recently played action names to avoid repeating.
 * @param rng - Random source returning a number in `[0, 1)`.
 * @returns Selected action metadata, or `undefined` when no playable action exists.
 */
export function chooseContextualCueAction(
  actions: readonly PetActionMeta[],
  cue: PetNoticeActionHint,
  recentNames: readonly string[],
  rng: () => number,
): PetActionMeta | undefined {
  const playable = actions.filter(
    action => action.role !== 'idle' && action.pool !== 'sleep' && action.pool !== 'drag',
  )
  const preferredNames = CONTEXTUAL_CUE_CLIPS[cue]
  const exactMatches: PetActionMeta[] = []
  for (const name of preferredNames) {
    const found = playable.find(action => action.name === name)
    if (found !== undefined) exactMatches.push(found)
  }
  if (exactMatches.length > 0) {
    return pickNonRepeating(exactMatches, recentNames, rng)
  }
  if (cue === 'hungry') {
    const baifan = playable.filter(action => action.pool === 'baifan' || action.category === '吃什么')
    if (baifan.length > 0) return pickNonRepeating(baifan, recentNames, rng)
  }
  if (cue === 'thirsty') {
    const food = playable.filter(action => action.category === '吃什么' || action.category === '小动作')
    if (food.length > 0) return pickNonRepeating(food, recentNames, rng)
  }
  if (cue === 'sleepy') {
    const rest = playable.filter(action => matchesActionOrCategory(action, SLEEPY_CATEGORY_RE))
    if (rest.length > 0) return pickNonRepeating(rest, recentNames, rng)
  }
  if (cue === 'listen' || cue === 'think') {
    const thinking = playable.filter(action => action.pool === 'turn' || THINKING_REACTION_RE.test(action.name))
    if (thinking.length > 0) return pickNonRepeating(thinking, recentNames, rng)
  }
  if (cue === 'care') {
    const whispers = playable.filter(action => action.category === 'whisper')
    if (whispers.length > 0) return pickNonRepeating(whispers, recentNames, rng)
  }
  const clicks = playable.filter(action => action.pool === 'click')
  if (clicks.length > 0) return pickNonRepeating(clicks, recentNames, rng)
  return pickNonRepeating(playable, recentNames, rng)
}

/**
 * Map companion snapshot mood labels (e.g. "心情暖洋洋", "平静、温和") into discrete `PetChatAffectMood` values.
 * @param moodLabel - Human-readable companion mood label.
 * @returns Discrete chat affect mood category.
 */
export function inferCompanionMoodAffect(moodLabel: string): PetChatAffectMood {
  const text = moodLabel.trim()
  if (!text) return 'neutral'
  if (/生气|烦躁|炸毛|委屈|气鼓鼓|愤怒/u.test(text)) return 'angry'
  if (/傲娇|小脾气|哼/u.test(text)) return 'tsundere'
  if (/害羞|脸红|不好意思|羞涩/u.test(text)) return 'shy'
  if (/暖洋洋|开心|愉悦|雀跃|元气|明快|快乐|兴奋|甜甜/u.test(text)) return 'happy'
  if (/好奇|专注|思考|探索|新鲜/u.test(text)) return 'curious'
  return 'neutral'
}

const AFFECT_ANGRY_RE = /气死|气急败坏|太过分|忍无可忍|不许熬夜|赶紧去睡|马上睡觉|甩你一脸|拍扁你|真生气了|有点生气|气鼓鼓|💢/u
const AFFECT_TSUNDERE_RE = /(?:^|[，。！？\s~～])哼[！!~～，。]?|才不是|才没有|笨蛋|略略略|谁管你|才不理你|勉强原谅|有点小别扭|消了点气/u
const AFFECT_SHY_RE = /害羞|脸红|人家才|讨厌啦|怪不好意思|呜哇.*夸/u
const AFFECT_HAPPY_RE = /太棒啦|太好啦|好耶|搞定啦|完美解决|哈哈|超开心|干得漂亮|被安抚|暖洋洋|🎉|✨/u
const AFFECT_CURIOUS_RE = /好奇怪|真有趣|让我猜猜|为什么会|值得琢磨|咦[？?，]/u

/**
 * 从聊天完成文本或心情标签做纯本地 0-Token 轻情绪推断，不发起任何模型调用。
 * @param text - 回复摘要或情绪标签文本。
 * @returns 轻情绪类型与归一化强度 `[0, 1]`。
 */
export function inferChatAffectFromText(text: string): { mood: PetChatAffectMood; intensity: number } {
  const sample = text.trim().slice(0, 360)
  if (sample.length === 0) return { mood: 'neutral', intensity: 0 }
  if (AFFECT_ANGRY_RE.test(sample)) {
    const strong = /[！!]{2,}|💢|拍扁|甩你一脸|忍无可忍|气鼓鼓/u.test(sample)
    return { mood: 'angry', intensity: strong ? 0.82 : 0.66 }
  }
  if (AFFECT_TSUNDERE_RE.test(sample)) {
    return { mood: 'tsundere', intensity: 0.65 }
  }
  if (AFFECT_SHY_RE.test(sample)) {
    return { mood: 'shy', intensity: 0.64 }
  }
  if (AFFECT_HAPPY_RE.test(sample)) {
    return { mood: 'happy', intensity: 0.68 }
  }
  if (AFFECT_CURIOUS_RE.test(sample)) {
    return { mood: 'curious', intensity: 0.56 }
  }
  return { mood: 'neutral', intensity: 0.2 }
}

/**
 * 为学习/讲解互动反应挑选契合语境的本地非阻塞动作（`aha`/`explored` 选雀跃开心动作，`confused` 选思考冒泡/碎碎念动作）。
 * @param actions - 当前形象可用动作列表。
 * @param kind - 讲解反应类型。
 * @param current - 当前正在播放的动作名称（尽量避开连续重复）。
 * @param rng - `0..1` 随机源。
 * @param facing - 当前角色朝向，用于避开不可镜像动作。
 * @returns 选中的本地动作元数据；无候选时返回 `undefined`。
 */
export function chooseExplainReactionAction(
  actions: readonly PetActionMeta[],
  kind: 'aha' | 'confused' | 'explored',
  current: string | undefined,
  rng: () => number,
  facing: PetScheduleState['facing'] = 'left',
): PetActionMeta | undefined {
  const mirrorAllowed = (action: PetActionMeta): boolean => facing === 'left' || action.noMirror !== true
  const stationary = actions.filter(
    action => action.role === 'action'
      && action.pool !== 'sleep'
      && action.pool !== 'drag'
      && action.pool !== 'baifan'
      && action.pool !== 'move'
      && action.pool !== 'turn'
      && mirrorAllowed(action),
  )
  const fallbackPool = (): PetActionMeta[] => {
    const allowed = actions.filter(mirrorAllowed)
    return allowed.length > 0 ? allowed : [...actions]
  }
  if (kind === 'confused') {
    const thinking = stationary.filter(action => THINKING_REACTION_RE.test(action.name))
    if (thinking.length > 0) return pick(thinking, current, rng, action => action.name)
    return chooseEvent(fallbackPool(), 'whisper', current, rng) ?? chooseClick(fallbackPool(), rng)
  }
  const cheerful = stationary.filter(action => CHEERFUL_REACTION_RE.test(action.name))
  if (cheerful.length > 0) return pick(cheerful, current, rng, action => action.name)
  return chooseClick(fallbackPool(), rng)
}

function clampWeight(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 100) / 100
}

/**
 * Deterministically adjust mechanical scheduler weights from simulated companion mood, vitals, and rest phase.
 * Pure helper: never mutates `base` and never produces negative weights.
 * @param base - Base scheduler weight configuration.
 * @param actions - Available pet actions used to seed missing category weights.
 * @param companionState - Optional live companion mood, vitals, and rest-phase snapshot.
 * @returns Modulated copy of the scheduler configuration.
 */
export function modulateSchedulerConfig(
  base: PetSchedulerConfig,
  actions: readonly PetActionMeta[],
  companionState?: PetCompanionState,
): PetSchedulerConfig {
  const categories: Record<string, number> = {}
  for (const [key, value] of Object.entries(base.categories)) {
    categories[key] = clampWeight(value)
  }
  for (const action of actions) {
    if (action.pool === 'category' && action.category !== undefined && !(action.category in categories)) {
      categories[action.category] = 10
    }
  }
  if (companionState === undefined) {
    return {
      top: {
        idle: clampWeight(base.top.idle),
        turn: clampWeight(base.top.turn),
        move: clampWeight(base.top.move),
      },
      categories,
      ...(base.action === undefined ? {} : { action: clampWeight(base.action) }),
    }
  }
  if (
    companionState.resting === 'sleep'
    || companionState.silent === true
    || companionState.vibePreset === 'focus-silent'
    || companionState.fullscreenSuppressed === true
  ) {
    return {
      top: { idle: Math.max(1, clampWeight(base.top.idle)), turn: 0, move: 0 },
      categories,
      action: 0,
    }
  }

  let idleWeight = clampWeight(base.top.idle)
  let turnWeight = clampWeight(base.top.turn)
  let moveWeight = clampWeight(base.top.move)
  let actionWeight = clampWeight(base.action ?? 80)

  const hunger = companionState.vitals?.hunger ?? 0
  const thirst = companionState.vitals?.thirst ?? 0
  const sleepiness = companionState.vitals?.sleepiness ?? 0
  const anger = companionState.anger ?? 0
  const sleepy = sleepiness > 0.65 || companionState.resting === 'nap'
  const hungry = hunger > 0.6 || thirst > 0.7
  const energy = companionState.mood?.energy ?? 0.5
  const warmth = companionState.mood?.warmth ?? 0.5
  const activity = companionState.activity?.trim() ?? ''

  const categoryActions = new Map<string, PetActionMeta[]>()
  for (const action of actions) {
    if (action.pool !== 'category' || action.category === undefined) continue
    const list = categoryActions.get(action.category)
    if (list !== undefined) list.push(action)
    else categoryActions.set(action.category, [action])
  }
  const categoryMatches = (key: string, pattern: RegExp): boolean =>
    pattern.test(key) || (categoryActions.get(key)?.some(action => pattern.test(action.name)) === true)

  if (sleepy) {
    idleWeight *= 1.35
    moveWeight *= 0.35
    turnWeight *= 0.6
    let matchedSleepyCategory = false
    for (const key of Object.keys(categories)) {
      if (categoryMatches(key, SLEEPY_CATEGORY_RE)) {
        categories[key] = clampWeight((categories[key] ?? 10) * 2.4)
        matchedSleepyCategory = true
      }
    }
    if (matchedSleepyCategory) {
      for (const key of Object.keys(categories)) {
        if (!categoryMatches(key, SLEEPY_CATEGORY_RE)) {
          categories[key] = clampWeight((categories[key] ?? 10) * 0.45)
        }
      }
    }
    actionWeight *= matchedSleepyCategory ? 1.15 : 0.85
  }

  if (hungry) {
    idleWeight *= 1.15
    moveWeight *= 0.65
    let matchedFoodCategory = false
    for (const key of Object.keys(categories)) {
      if (categoryMatches(key, HUNGRY_CATEGORY_RE)) {
        categories[key] = clampWeight((categories[key] ?? 10) * 1.8)
        matchedFoodCategory = true
      }
    }
    actionWeight *= matchedFoodCategory ? 1.15 : 0.85
  }

  if (activity.length > 0) {
    if (/散步|晚餐|早餐|午餐|吃饭|零食|茶歇/u.test(activity)) {
      for (const key of Object.keys(categories)) {
        if (categoryMatches(key, HUNGRY_CATEGORY_RE)) {
          categories[key] = clampWeight((categories[key] ?? 10) * 2.2)
        }
      }
      if (/散步/u.test(activity)) moveWeight *= 1.4
    } else if (/看书|阅读|学习|推进|工作|写代码|整理/u.test(activity)) {
      for (const key of Object.keys(categories)) {
        if (key === '小动作') categories[key] = clampWeight((categories[key] ?? 10) * 1.6)
        else if (key === '玩耍') categories[key] = clampWeight((categories[key] ?? 10) * 0.5)
      }
      moveWeight *= 0.5
    } else if (/小憩|休息|午休|放空|发呆/u.test(activity)) {
      for (const key of Object.keys(categories)) {
        if (key === '小动作') categories[key] = clampWeight((categories[key] ?? 10) * 1.5)
      }
      moveWeight *= 0.35
    } else if (/玩|游戏|娱乐|摸鱼|逛/u.test(activity)) {
      for (const key of Object.keys(categories)) {
        if (categoryMatches(key, LIVELY_CATEGORY_RE)) {
          categories[key] = clampWeight((categories[key] ?? 10) * 1.9)
        }
      }
    }
  }

  if (anger >= 0.6) {
    for (const key of Object.keys(categories)) {
      if (categoryMatches(key, LIVELY_CATEGORY_RE)) {
        categories[key] = clampWeight((categories[key] ?? 10) * 0.45)
      }
    }
  }

  if (!sleepy && (energy > 0.68 || warmth > 0.68)) {
    const energetic = energy > 0.68
    idleWeight *= 0.9
    turnWeight *= 1.15
    moveWeight *= energetic ? 1.25 : 1.08
    actionWeight *= energetic ? 1.3 : 1.18
    for (const key of Object.keys(categories)) {
      if (categoryMatches(key, LIVELY_CATEGORY_RE)) {
        categories[key] = clampWeight((categories[key] ?? 10) * 1.4)
      }
    }
  }

  if (companionState.vibePreset === 'quiet-companion') {
    idleWeight *= 1.25
    moveWeight *= 0.65
    actionWeight *= 0.78
  } else if (companionState.vibePreset === 'chatty-clingy') {
    idleWeight *= 0.75
    turnWeight *= 1.2
    actionWeight *= 1.32
  }

  const modulated: PetSchedulerConfig = {
    top: {
      idle: clampWeight(idleWeight),
      turn: clampWeight(turnWeight),
      move: clampWeight(moveWeight),
    },
    categories,
    action: clampWeight(actionWeight),
  }
  if (sleepy) {
    sleepyModulatedConfigs.add(modulated)
  }
  return modulated
}
