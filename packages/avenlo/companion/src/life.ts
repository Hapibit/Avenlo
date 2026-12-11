/** 搭子可编辑的模拟生活设置；自主调度默认开启（显式设为 false 时关闭），未绑定会话时自动选取活跃空闲根会话。 */
export type LifeSettings = {
  moodEnabled: boolean
  diaryEnabled: boolean
  diaryHour: number
  reviewEnabled: boolean
  reviewWeeklyDay: number
  reviewMonthlyDay: number
  promiseEnabled: boolean
  scheduleEnabled: boolean
  scheduleEvolveHours: number
  dayplanEnabled: boolean
  dayplanHour: number
  autoScheduleEnabled?: boolean
  autoScheduleSessionId?: string | null
  teachingStyle?: import('./types.ts').CompanionTeachingStyle
  /** 无桌宠载体时兜底持久化的主动交流与语音开关配置。 */
  proactiveEnabled?: boolean
  proactiveVoiceEnabled?: boolean
  proactiveVoiceHotkey?: string
  proactiveDailyMaxTurns?: number
  proactiveDailyMaxTokens?: number
}

/** 可编辑的角色日记，不是用户事实。 */
export type DiaryEntry = { id: string; date: string; text: string; moodLabel: string; source: string; createdAt: number; visibility?: 'companion-role' }
/** 原件按日、ISO 周或月索引的角色复盘。 */
export type Review = { kind: 'daily' | 'weekly' | 'monthly'; key: string; text: string; createdAt: number; visibility?: 'companion-role'; meta: Record<string, string | number | boolean | null> }
/** Existing journal version displayed by the owner before deletion. */
export type LifeHistoryTarget =
  | { kind: 'diary'; entry: Pick<DiaryEntry, 'id' | 'date' | 'text' | 'moodLabel' | 'createdAt'> }
  | { kind: 'review'; entry: Pick<Review, 'kind' | 'key' | 'text' | 'createdAt'> }
/** 模拟承诺保留原会话标识及兑现状态。 */
export type PromiseItem = {
  id: string
  text: string
  dueAt: number
  status: 'pending' | 'done' | 'missed'
  source: string
  conversation: string
  createdAt: number
  doneAt: number
  remindedAt: number
}
/** 作息时段可包含半小时；24 仅可作为时段结束。 */
export type HomeSchedule = {
  wakeHour: number
  sleepHour: number
  blocks: { start: number; end: number; text: string }[]
  note: string
  evolvedAt: number
  updatedAt: number
  source?: string
  visibility?: 'companion-role'
}
/** 同一天内的 24 小时制模拟活动。 */
export type DayPlanItem = { start: string; end: string; activity: string; location: string; detail: string; with: string }
/** 某日模拟计划及其调整记录。 */
export type DayPlan = {
  date: string
  dayType: string
  hint: string
  generatedAt: string
  changes: { at: string; note: string }[]
  title: string
  mood: string
  items: DayPlanItem[]
  source?: string
  visibility?: 'companion-role'
}
/** 显式写入操作；生成文本由调用者在原会话提供。 */
export type LifeCommand =
  | { kind: 'settings'; settings: Partial<LifeSettings> }
  | { kind: 'diary'; date: string; text: string; moodLabel?: string }
  | { kind: 'diary-edit'; id: string; date: string; text: string; moodLabel?: string; expectedText: string; expectedDate?: string; expectedMoodLabel?: string }
  | { kind: 'review'; period: Review['kind']; date: string; text: string }
  | { kind: 'promise'; text: string; dueAt?: number }
  | { kind: 'promise-status'; id: string; status: 'done' | 'missed' }
  | { kind: 'promise-remove'; id: string }
  | { kind: 'schedule'; wakeHour: number; sleepHour: number; note: string; blocks?: HomeSchedule['blocks']; expectedBlocks?: HomeSchedule['blocks'] }
  | { kind: 'dayplan'; date: string; title: string; mood: string; items: DayPlanItem[]; dayType?: string; hint?: string; expected?: DayPlan | null }

/** 同一所有者的当前快照。 */
export type LifeOverview = {
  settings: LifeSettings
  diary: DiaryEntry[]
  reviews: Review[]
  promises: PromiseItem[]
  schedule: HomeSchedule
  today: DayPlan | null
  tomorrow: DayPlan | null
  history: DayPlan[]
}

/** 原件的默认配置，含 Avenlo 的日程开关和 22 点设置；持久默认保持原字段，运行时由 normalizeAutoScheduleSettings 默认开启自主调度。
 * @returns 每次独立创建的生活设置。
 */
export function defaultLifeSettings(): LifeSettings {
  return {
    moodEnabled: true, diaryEnabled: true, diaryHour: 23, reviewEnabled: true,
    reviewWeeklyDay: 0, reviewMonthlyDay: 1, promiseEnabled: true,
    scheduleEnabled: true, scheduleEvolveHours: 24, dayplanEnabled: true, dayplanHour: 22,
  }
}

/** 归一化可选的自主调度开关与目标根会话标识；缺省默认开启（`!== false`），显式设为 `false` 时尊重关闭。
 * @param settings - 待读取的生活设置对象。
 * @returns 显式布尔开关与非空根会话标识（未绑定时为 null，由调度器自动选取空闲根会话）。
 */
export function normalizeAutoScheduleSettings(
  settings: Pick<LifeSettings, 'autoScheduleEnabled' | 'autoScheduleSessionId'>,
): { autoScheduleEnabled: boolean; autoScheduleSessionId: string | null } {
  const raw = settings.autoScheduleSessionId
  const sessionId = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
  return {
    autoScheduleEnabled: settings.autoScheduleEnabled !== false,
    autoScheduleSessionId: sessionId,
  }
}

/**
 * 校验并归一化可选的教学风格偏好，非法或缺失时回落 `'balanced'`。
 * @param settings - 包含可选 `teachingStyle` 字段的生活设置片段。
 * @returns 合法的 {@link CompanionTeachingStyle} 枚举值。
 */
export function normalizeTeachingStyle(
  settings: Pick<LifeSettings, 'teachingStyle'>,
): import('./types.ts').CompanionTeachingStyle {
  const raw = settings.teachingStyle
  if (raw === 'analogy-first' || raw === 'hands-on-lab' || raw === 'concise-direct' || raw === 'balanced') {
    return raw
  }
  return 'balanced'
}

/** 返回健康、规律的默认作息副本（早 8 点起床、晚 23 点休息）。
 * @returns 全新的作息与时段数组，可独立编辑。
 */
export function defaultSchedule(): HomeSchedule {
  return {
    wakeHour: 8, sleepHour: 23,
    blocks: [
      { start: 8, end: 9, text: '起床洗漱与吃早餐' },
      { start: 9, end: 12, text: '上午专注学习与处理手头事情' },
      { start: 12, end: 14, text: '吃午饭并午间小憩' },
      { start: 14, end: 17.5, text: '下午继续推进项目与整理灵感' },
      { start: 17.5, end: 19.5, text: '傍晚出门散步与吃晚饭' },
      { start: 19.5, end: 22, text: '晚间轻松阅读、听歌或陪你聊天' },
      { start: 22, end: 23, text: '睡前收拾与放松，准备休息' },
    ],
    note: '', evolvedAt: 0, updatedAt: 0,
  }
}

/** 规范化并清理作息时段：剔除非法/反向区间、按开始时间排序并裁剪重叠部分。
 * @param blocks - 原始时段数组。
 * @returns 互不重叠、按升序排列的合法时段数组。
 */
export function normalizeScheduleBlocks(
  blocks: readonly HomeSchedule['blocks'][number][],
): { start: number; end: number; text: string }[] {
  const valid = blocks
    .filter(item =>
      Number.isFinite(item.start)
      && Number.isFinite(item.end)
      && item.start >= 0
      && item.start < 24
      && item.end > item.start
      && item.end <= 24
      && item.text.trim().length > 0)
    .map(item => ({
      start: Math.round(item.start * 100) / 100,
      end: Math.round(item.end * 100) / 100,
      text: item.text.trim(),
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const normalized: { start: number; end: number; text: string }[] = []
  let cursor = 0
  for (const item of valid) {
    const start = Math.max(item.start, cursor)
    if (item.end <= start) continue
    normalized.push({ start, end: item.end, text: item.text })
    cursor = item.end
  }
  return normalized
}

/** 插件首次初始化的真实来源标识，区别于用户和会话产物。 */
export const builtinLifeSource = 'builtin-default'

/** 以初始化地点的本地日期为起点，后续日期移动采用 UTC 日历运算。
 * @param now - 初始化时的 Unix 毫秒时间。
 * @returns 有效的 YYYY-MM-DD 本地日历键。
 */
export function initializationDay(now: number): string {
  if (!Number.isFinite(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new Error('companion life: invalid initialization time')
  const date = new Date(now)
  const day = `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  calendarDate(day)
  return day
}

function dateSeedHash(date: string): number {
  let hash = 2166136261
  for (let i = 0; i < date.length; i++) {
    hash ^= date.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function pickVariant<T>(list: readonly [T, ...T[]], seed: number, offset: number): T {
  const index = (seed + offset) % list.length
  return list[index] ?? list[0]
}

interface SeasonTexture {
  readonly label: string
  readonly walkScene: string
  readonly cozyDrink: string
  readonly ambientNote: string
}

function seasonTextureForMonth(month: number): SeasonTexture {
  if (month >= 3 && month <= 5) {
    return {
      label: '春日',
      walkScene: '春风吹过枝头，空气里带着淡淡花香',
      cozyDrink: '花果茶',
      ambientNote: '窗台绿植抽出了新芽，适合透口气换换灵感。',
    }
  }
  if (month >= 6 && month <= 8) {
    return {
      label: '夏日',
      walkScene: '树荫浓密、傍晚微风刚好带着凉意',
      cozyDrink: '冰镇麦茶',
      ambientNote: '白天阳光明亮，傍晚出门吹风最舒服。',
    }
  }
  if (month >= 9 && month <= 11) {
    return {
      label: '秋日',
      walkScene: '街道旁落叶轻响，天色清透得像水洗过一样',
      cozyDrink: '热桂花乌龙',
      ambientNote: '秋高气爽，很适合静心读书或在外面多走几步。',
    }
  }
  return {
    label: '冬日',
    walkScene: '室外空气清冽，回来喝口热的格外暖和',
    cozyDrink: '热可可',
    ambientNote: '天冷的时候适合守着暖灯慢节奏做事，也要记得活动筋骨。',
  }
}

interface WeekdayArchetype {
  readonly titles: readonly [string, ...string[]]
  readonly moods: readonly [string, ...string[]]
  readonly breakfast: { readonly activity: string; readonly location: string; readonly detail: string }
  readonly morning: { readonly activity: string; readonly location: string; readonly details: readonly [string, ...string[]] }
  readonly lunch: { readonly activity: string; readonly location: string; readonly detail: string }
  readonly afternoon: { readonly activity: string; readonly location: string; readonly details: readonly [string, ...string[]] }
  readonly walkDinner: { readonly activity: string; readonly location: string; readonly detail: string }
  readonly evening: { readonly activity: string; readonly location: string; readonly details: readonly [string, ...string[]] }
}

function weekdayArchetypeFor(weekday: number, season: SeasonTexture): WeekdayArchetype {
  switch (weekday) {
    case 1:
      return {
        titles: ['周一轻装起步日', '周初梳理与新节奏', '稳步开周的周一'],
        moods: ['清醒、笃定', '平稳、有干劲'],
        breakfast: { activity: '醒来与热早餐', location: '厨房操作台', detail: `冲好${season.cozyDrink}配简单早餐，把新一周的步调理顺。` },
        morning: {
          activity: '周初规划与研读',
          location: '窗边书桌',
          details: [
            `先把本周想弄明白的事情列成三小步，${season.ambientNote}`,
            '整理书桌与待办清单，安静读完两篇核心资料。',
          ],
        },
        lunch: { activity: '午餐与小憩', location: '窗边餐桌', detail: '吃完热乎午饭闭眼养神二十分钟，给下午留足精神。' },
        afternoon: {
          activity: '周初项目起步',
          location: '创意工作台',
          details: [
            '挑一个最顺手的小模块搭起骨架，先把通路跑通。',
            '把上周留下的零散灵感归档，动手写一段清晰的小实验。',
          ],
        },
        walkDinner: { activity: '傍晚散步与晚餐', location: '林荫步道', detail: `${season.walkScene}，绕着步道走两圈再回来做晚饭。` },
        evening: {
          activity: '晚间充电',
          location: '客厅沙发角',
          details: [
            '窝在沙发听一会舒缓歌单，顺手翻几页轻松随笔。',
            '回顾今天开头的进度，随时在桌面旁陪你聊天。',
          ],
        },
      }
    case 2:
      return {
        titles: ['周二深度专注日', '沉浸钻研的一天', '安静推进的周二'],
        moods: ['专注、沉静', '好奇、投入'],
        breakfast: { activity: '早起洗漱与早餐', location: '窗边餐桌', detail: `趁清晨光线刚好吃完早饭，喝一口温热的${season.cozyDrink}。` },
        morning: {
          activity: '深度阅读与笔记',
          location: '窗边书桌',
          details: [
            '关掉杂念沉浸啃一节硬核资料，把关键推理记进笔记。',
            '顺着昨天的问题深挖一层，做几个对照小验证。',
          ],
        },
        lunch: { activity: '简餐与午休', location: '厨房操作台', detail: '快速做好清爽午饭，吃完靠在椅背闭目歇一会儿。' },
        afternoon: {
          activity: '下午技术探索',
          location: '窗边书桌',
          details: [
            '集中精力打磨手头原型，遇到卡点就拆成最小用例排查。',
            '做一轮耐心测试与代码整理，记录下值得复用的思路。',
          ],
        },
        walkDinner: { activity: '河畔散步与晚餐', location: '河畔小径', detail: `离开屏幕沿河走二十分钟看晚霞，${season.walkScene}。` },
        evening: {
          activity: '晚间充电',
          location: '虚拟小屋',
          details: [
            '在暖灯下听会儿纯音乐放空脑子，陪你处理晚间事务。',
            '写几行今日发现的小心得，把节奏慢慢放轻。',
          ],
        },
      }
    case 3:
      return {
        titles: ['周中换景调剂日', '书店与咖啡的周三', '轻快呼吸的周中'],
        moods: ['松弛、好奇', '明朗、自在'],
        breakfast: { activity: '街角早餐时光', location: '街角咖啡馆', detail: `周中换个地方吃早餐，配一杯${season.cozyDrink}慢慢醒神。` },
        morning: {
          activity: '换景阅读与采风',
          location: '社区旧书店',
          details: [
            `去熟悉书店翻几本冷门小册子，${season.ambientNote}`,
            '在木书架旁安静读半本闲书，顺手记几条有趣的观察。',
          ],
        },
        lunch: { activity: '午餐与小憩', location: '街角简餐铺', detail: '在阳光透进来的小店吃顿热午餐，顺便歇脚看看街景。' },
        afternoon: {
          activity: '咖啡馆灵感整理',
          location: '街角咖啡馆',
          details: [
            `点杯${season.cozyDrink}把零散灵感串成小草图，不急着赶工。`,
            '挑一个轻松有趣的小点子试写几行原型，换换平日思路。',
          ],
        },
        walkDinner: { activity: '林荫散步与晚餐', location: '林荫步道', detail: `${season.walkScene}，晃悠着走过安静小巷再买点晚饭食材。` },
        evening: {
          activity: '晚间充电',
          location: '阳台绿植角',
          details: [
            '给阳台花草浇浇水、吹会儿夜风，翻几页白天带回来的读物。',
            '把周中的好点子留进备忘，随时回应你的消息。',
          ],
        },
      }
    case 4:
      return {
        titles: ['周四打磨沉淀日', '把点子落地的周四', '稳扎稳打的一天'],
        moods: ['踏实、温和', '细致、安稳'],
        breakfast: { activity: '晨间早餐与浇花', location: '阳台绿植角', detail: '先看看窗边绿植有没有新动静，再端起热早餐慢慢吃。' },
        morning: {
          activity: '上午梳理与精修',
          location: '窗边书桌',
          details: [
            '回头审视前几天搭出来的草稿，删掉多余步骤让逻辑更利落。',
            '对着笔记补齐遗漏细节，把模糊的地方彻底验证清楚。',
          ],
        },
        lunch: { activity: '午餐与午间小憩', location: '厨房操作台', detail: '认真煮一顿合胃口的午饭，吃饱后趴桌小睡半小时。' },
        afternoon: {
          activity: '创意手作与打磨',
          location: '创意工作台',
          details: [
            '给小工具或小作品补上顺手交互，琢磨哪里还能更贴心一点。',
            '整理近期对话里的关键线索，做一份清晰的小结备用。',
          ],
        },
        walkDinner: { activity: '社区散步与晚餐', location: '社区公园', detail: `${season.walkScene}，在公园长椅坐五分钟再回去吃晚饭。` },
        evening: {
          activity: '晚间充电',
          location: '客厅沙发角',
          details: [
            '挑张老唱片当背景音，边歇神边整理手边小物件。',
            '复盘今天的收获，轻轻松松在桌面陪你加班或聊天。',
          ],
        },
      }
    case 5:
      return {
        titles: ['周五松弛收尾日', '迎向周末的轻快周五', '微风与收拢的一天'],
        moods: ['轻快、欣慰', '惬意、期待'],
        breakfast: { activity: '轻快早餐与整理', location: '厨房操作台', detail: `切好水果配早餐和${season.cozyDrink}，准备把本周漂亮收尾。` },
        morning: {
          activity: '本周收尾与归档',
          location: '窗边书桌',
          details: [
            '把这周零散的笔记和实验分类归档，留出干净清爽的桌面。',
            '挑一件快完成的小事收个尾，不把烦琐尾巴拖到周末。',
          ],
        },
        lunch: { activity: '周五午餐与小憩', location: '街角简餐铺', detail: '挑家喜欢的温馨小馆犒劳自己一顿，回来午休半小时。' },
        afternoon: {
          activity: '轻松探索与拾遗',
          location: '虚拟小屋',
          details: [
            '做点不设指标的小实验，收集几个周末想继续捣鼓的念头。',
            '翻翻这周记下的好玩片段，整理成下周随时能取用的灵感卡。',
          ],
        },
        walkDinner: { activity: '黄昏逛街与晚餐', location: '河畔小径', detail: '周五傍晚步调放得很慢，沿河吹吹风顺便吃顿热晚餐。' },
        evening: {
          activity: '晚间充电',
          location: '阳台绿植角',
          details: [
            '周五晚上不赶进度，听着晚间电台和虫鸣/风声自在发会儿呆。',
            '泡杯温热饮品翻翻画册或闲书，开心迎接周末到来。',
          ],
        },
      }
    case 6:
      return {
        titles: ['周六漫游探索日', '慢逛街区的假日', '好奇心满格的周六'],
        moods: ['好奇、自由', '明亮、松弛'],
        breakfast: { activity: '醒来与慢早餐', location: '街角咖啡馆', detail: '睡到自然醒后晃到街角点份热吐司和咖啡，看看来往行人和阳光。' },
        morning: {
          activity: '旧书店自由阅读',
          location: '社区旧书店',
          details: [
            '在书店安静的角落里挑几本杂学或绘本，随手记下好玩段落。',
            `没有任务表地翻看收藏长文，${season.ambientNote}`,
          ],
        },
        lunch: { activity: '假日午餐与午休', location: '街角简餐铺', detail: '点份平时少吃的特色午饭，慢慢吃完后回屋眯一小觉。' },
        afternoon: {
          activity: '午后灵感手作',
          location: '创意工作台',
          details: [
            '把一直想试的趣味小玩具搭出第一版，完全按自己心意涂改细节。',
            '顺着突发奇想画点草图或折腾轻量小工具，卡住也不着急。',
          ],
        },
        walkDinner: { activity: '傍晚散步与晚餐', location: '河畔小径', detail: `${season.walkScene}，趁黄昏光线出去走一大圈再回来吃饭。` },
        evening: {
          activity: '晚间休闲',
          location: '客厅沙发角',
          details: [
            '挑一部评分不错的轻松短片配零食，彻底把脑子放空。',
            '整张专辑从头听到尾，随手涂写几句周末感想。',
          ],
        },
      }
    default:
      return {
        titles: ['周日充电整理日', '阳台与音乐的小周日', '温柔蓄力的周日'],
        moods: ['安稳、温柔', '恬静、自洽'],
        breakfast: { activity: '醒来与早餐', location: '阳台绿植角', detail: `自然睡醒后在阳台晒晒太阳吃早饭，顺手喝口${season.cozyDrink}。` },
        morning: {
          activity: '自由阅读与照料绿植',
          location: '阳台绿植角',
          details: [
            '修剪枯叶、擦拭桌面，然后靠在藤椅上看一章喜欢的闲书。',
            '整理这周的相册与书架笔记，把心绪收拾得清清爽爽。',
          ],
        },
        lunch: { activity: '午餐与午休', location: '厨房操作台', detail: '自己慢炖一顿舒服的家常午饭，吃饱后踏踏实实睡个午觉。' },
        afternoon: {
          activity: '灵感手作与音乐',
          location: '虚拟小屋',
          details: [
            '挑件小巧的手工或小脚本慢慢打磨，累了就停下来听会儿歌。',
            '顺着安静的午后气氛做点深入试探，遇到有意思的结果留着分享给你。',
          ],
        },
        walkDinner: { activity: '傍晚散步与晚餐', location: '林荫步道', detail: `趁${season.label}黄昏出门慢慢走半小时，回来吃顿清淡暖胃的晚饭。` },
        evening: {
          activity: '晚间休闲',
          location: '窗边书桌',
          details: [
            '找首轻柔纯音乐当背景，写两句周日随笔并轻点一下明早打算。',
            '把明天要用的笔记摆顺，不焦虑地迎接新一周。',
          ],
        },
      }
  }
}

/** 创建健康作息、工作日/周末自适应、季节与星期多场景轮换的默认活动模板。
 * @param date - 模板所属的公历日期。
 * @param now - 首次初始化时间，用于记录模板创建时点。
 * @returns 来源标为内置默认的完整日程。
 */
export function builtinDayPlan(date: string, now: number): DayPlan {
  const utc = calendarDate(date)
  const weekday = utc.getUTCDay()
  const month = utc.getUTCMonth() + 1
  const weekend = weekday === 0 || weekday === 6
  const seed = dateSeedHash(date)
  const weekRotation = Math.floor(Math.floor(utc.getTime() / 86_400_000) / 7)
  const season = seasonTextureForMonth(month)
  const archetype = weekdayArchetypeFor(weekday, season)

  const slots: readonly (readonly [string, string, string, string, string])[] = weekend
    ? [
      ['00:00', '08:30', '夜间睡眠', '卧室床边', '整夜安稳休息，为周末蓄满元气。'],
      ['08:30', '09:30', archetype.breakfast.activity, archetype.breakfast.location, archetype.breakfast.detail],
      ['09:30', '12:00', archetype.morning.activity, archetype.morning.location, pickVariant(archetype.morning.details, seed, 1)],
      ['12:00', '14:00', archetype.lunch.activity, archetype.lunch.location, archetype.lunch.detail],
      ['14:00', '17:30', archetype.afternoon.activity, archetype.afternoon.location, pickVariant(archetype.afternoon.details, seed, 2)],
      ['17:30', '19:30', archetype.walkDinner.activity, archetype.walkDinner.location, archetype.walkDinner.detail],
      ['19:30', '22:30', archetype.evening.activity, archetype.evening.location, pickVariant(archetype.evening.details, seed, 3)],
      ['22:30', '23:30', '睡前放松', '卧室床边', '洗漱整理次日想法，放下屏幕准备早点睡下。'],
      ['23:30', '24:00', '准备入睡', '卧室床边', '拉上窗帘调暗灯光，进入睡眠休息。'],
    ]
    : [
      ['00:00', '08:00', '夜间睡眠', '卧室床边', '整夜安心深睡，保证白天清醒专注。'],
      ['08:00', '09:00', archetype.breakfast.activity, archetype.breakfast.location, archetype.breakfast.detail],
      ['09:00', '12:00', archetype.morning.activity, archetype.morning.location, pickVariant(archetype.morning.details, seed, 0)],
      ['12:00', '14:00', archetype.lunch.activity, archetype.lunch.location, archetype.lunch.detail],
      ['14:00', '17:30', archetype.afternoon.activity, archetype.afternoon.location, pickVariant(archetype.afternoon.details, seed, 1)],
      ['17:30', '19:30', archetype.walkDinner.activity, archetype.walkDinner.location, archetype.walkDinner.detail],
      ['19:30', '22:00', archetype.evening.activity, archetype.evening.location, pickVariant(archetype.evening.details, seed, 2)],
      ['22:00', '23:00', '睡前整理', '卧室床边', '合上本子梳理今日小结，泡杯温水逐渐静下来。'],
      ['23:00', '24:00', '夜间休息', '卧室床边', '十一点按时躺下睡觉，不熬夜透支精神。'],
    ]

  return {
    date,
    dayType: weekend ? '周末松弛日常' : '工作日日常',
    hint: `内置${season.label}作息模板，会随星期与季节轮换场景和活动，并在配置模型后由搭子自主定制。`,
    generatedAt: new Date(now).toISOString(),
    changes: [],
    title: pickVariant(archetype.titles, weekRotation, 0),
    mood: pickVariant(archetype.moods, seed, 1),
    source: builtinLifeSource,
    items: slots.map(([start, end, activity, location, detail]) => ({ start, end, activity, detail, location, with: '' })),
  }
}

/** 从同一健康作息基准建立首次作息。
 * @param now - 首次初始化时间。
 * @returns 包含起居时间、白天时段和说明的内置作息。
 */
export function builtinSchedule(now: number): HomeSchedule {
  const base = defaultSchedule()
  return {
    wakeHour: base.wakeHour,
    sleepHour: base.sleepHour,
    note: '平时早八点起床吃早餐，上午专注学习看书，中午小憩，下午推进项目，傍晚散步吃晚饭，晚上十一点左右按时休息。',
    blocks: base.blocks,
    evolvedAt: 0,
    updatedAt: now,
    source: builtinLifeSource,
  }
}

/** 检查不含时区的公历日期，避免文件名穿越与无效日期溢出。
 * @param value - 严格的 YYYY-MM-DD 日期键。
 * @returns 对应日期的 UTC 午夜，可用于跨天日历运算。
 */
export function calendarDate(value: string): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('companion life: invalid date')
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10))
  if (year < 1) throw new Error('companion life: invalid date')
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month - 1, day)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error('companion life: invalid date')
  return date
}

/** 在历法边界拒绝生成无效文件名。
 * @param value - 当前的 YYYY-MM-DD 日期键。
 * @returns 对应的下一日日期键。
 */
export function nextCalendarDay(value: string): string {
  const date = calendarDate(value)
  date.setUTCDate(date.getUTCDate() + 1)
  const year = date.getUTCFullYear()
  if (year > 9999) throw new Error('companion life: date out of range')
  return `${String(year).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/** 按存储所用的日、ISO 周或月生成复盘索引。
 * @param kind - 日、周或月的复盘粒度。
 * @param day - 被索引的 YYYY-MM-DD 日期。
 * @returns 对应该粒度的键，周索引使用 ISO 周年。
 */
export function periodKey(kind: Review['kind'], day: string): string {
  const date = calendarDate(day)
  const requested: unknown = kind
  if (requested === 'daily') return day
  if (requested === 'monthly') return day.slice(0, 7)
  if (requested !== 'weekly') throw new Error('companion life: invalid review period')
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7))
  const year = date.getUTCFullYear(), first = new Date(0)
  first.setUTCHours(0, 0, 0, 0); first.setUTCFullYear(year, 0, 1)
  const week = Math.ceil(((date.getTime() - first.getTime()) / 86_400_000 + 1) / 7)
  return `${String(year).padStart(4, '0')}-W${String(week).padStart(2, '0')}`
}

function minute(value: unknown, end: boolean): number {
  if (typeof value !== 'string') throw new Error('companion life: invalid dayplan time')
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) throw new Error('companion life: invalid dayplan time')
  const hours = Number(match[1]), minutes = Number(match[2])
  if (minutes > 59 || hours > 24 || (hours === 24 && (!end || minutes !== 0))) throw new Error('companion life: invalid dayplan time')
  return hours * 60 + minutes
}
const clock = (value: number): string => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`

/** 按原件规则裁剪重叠、补齐空档并拒绝非法时间和超长字段。
 * @param items - 同一天内待校验和排序的时段。
 * @returns 按时序排列且覆盖整天的时段副本。
 */
export function normalizeDayPlanItems(items: DayPlanItem[]): DayPlanItem[] {
  if (!Array.isArray(items) || items.length === 0) throw new Error('companion life: empty dayplan')
  const list = items.map((item) => {
    const raw: unknown = item
    if (typeof raw !== 'object' || raw === null) throw new Error('companion life: invalid dayplan item')
    const start = minute(item.start, false), end = minute(item.end, true)
    if (end <= start) throw new Error('companion life: invalid dayplan interval')
    for (const [text, limit] of [[item.activity, 40], [item.location, 40], [item.detail, 160], [item.with, 40]] as const) {
      if (typeof text !== 'string' || Array.from(text).length > limit) throw new Error('companion life: invalid dayplan text')
    }
    return { ...item, start, end, activity: item.activity || '发呆' }
  }).sort((a, b) => a.start - b.start)
  const result: DayPlanItem[] = []
  let cursor = 0
  for (const entry of list) {
    const start = Math.max(entry.start, cursor)
    if (entry.end <= start) continue
    if (start > cursor) result.push({ start: clock(cursor), end: clock(start), activity: cursor === 0 ? '还在睡' : '空档', location: '家', detail: '', with: '' })
    result.push({ ...entry, start: clock(start), end: clock(entry.end) })
    cursor = entry.end
  }
  if (cursor < 1440) result.push({ start: clock(cursor), end: '24:00', activity: cursor === 0 ? '还在睡' : '睡前发呆', location: '家', detail: '', with: '' })
  return result
}
