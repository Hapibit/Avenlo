/** 搭子可编辑的模拟生活设置；自主调度默认开启（显式设为 false 时关闭），未绑定会话时自动选取活跃空闲根会话。 */
import { fnv1aHash, formatHalfHourClock, formatMinutesClock, isTimestampMs, localDay, parseClockMinutes } from './record-guard.ts'

/** 正交日常活动生活维度（D2A 内驱需求桶）。 */
export type ActivityDomain =
  | 'focus'
  | 'create'
  | 'read'
  | 'outdoor'
  | 'life_care'
  | 'social'
  | 'relax'
  | 'rest'

/** 搭子可编辑的模拟生活设置与自主调度配置。 */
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
/** 模拟承诺保留原会话标识及兑现状态，向后兼容持久化语音通话 `callId` 与因果结算水位线。 */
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
  callId?: string
  resolvedAt?: number
  updatedAt?: number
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
  if (!isTimestampMs(now)) throw new Error('companion life: invalid initialization time')
  const day = localDay(now)
  calendarDate(day)
  return day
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

const SEASON_TEXTURES: readonly [SeasonTexture, SeasonTexture, SeasonTexture, SeasonTexture] = [
  {
    label: '春日',
    walkScene: '春风吹过枝头，空气里带着淡淡花香',
    cozyDrink: '花果茶',
    ambientNote: '窗台绿植抽出了新芽，适合透口气换换灵感。',
  },
  {
    label: '夏日',
    walkScene: '树荫浓密、傍晚微风刚好带着凉意',
    cozyDrink: '冰镇麦茶',
    ambientNote: '白天阳光明亮，傍晚出门吹风最舒服。',
  },
  {
    label: '秋日',
    walkScene: '街道旁落叶轻响，天色清透得像水洗过一样',
    cozyDrink: '热桂花乌龙',
    ambientNote: '秋高气爽，很适合静心读书或在外面多走几步。',
  },
  {
    label: '冬日',
    walkScene: '室外空气清冽，回来喝口热的格外暖和',
    cozyDrink: '热可可',
    ambientNote: '天冷的时候适合守着暖灯慢节奏做事，也要记得活动筋骨。',
  },
]

function seasonTextureForMonth(month: number): SeasonTexture {
  const index = month >= 3 && month <= 5 ? 0 : month >= 6 && month <= 8 ? 1 : month >= 9 && month <= 11 ? 2 : 3
  return SEASON_TEXTURES[index]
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

type SlotLineSpec = readonly [activity: string, location: string, detail: string]
type SlotMultiSpec = readonly [activity: string, location: string, details: readonly [string, ...string[]]]
type WeekdayArchetypeSpec = readonly [
  titles: readonly [string, ...string[]],
  moods: readonly [string, ...string[]],
  breakfast: SlotLineSpec,
  morning: SlotMultiSpec,
  lunch: SlotLineSpec,
  afternoon: SlotMultiSpec,
  walkDinner: SlotLineSpec,
  evening: SlotMultiSpec,
]

const slot3 = ([activity, location, detail]: SlotLineSpec) => ({ activity, location, detail })
const slotMulti = ([activity, location, details]: SlotMultiSpec) => ({ activity, location, details })

const WEEKDAY_ARCHETYPE_BUILDERS: readonly [
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
  (s: SeasonTexture) => WeekdayArchetypeSpec,
] = [
  s => [
    ['周日充电整理日', '阳台与音乐的小周日', '温柔蓄力的周日'],
    ['安稳、温柔', '恬静、自洽'],
    ['醒来与早餐', '阳台绿植角', `自然睡醒后在阳台晒晒太阳吃早饭，顺手喝口${s.cozyDrink}。`],
    ['自由阅读与照料绿植', '阳台绿植角', [
      '修剪枯叶、擦拭桌面，然后靠在藤椅上看一章喜欢的闲书。',
      '整理这周的相册与书架笔记，把心绪收拾得清清爽爽。',
      '给窗台绿植换换位置晒匀阳光，再翻几页慢节奏散文。',
    ]],
    ['午餐与午休', '厨房操作台', '自己慢炖一顿舒服的家常午饭，吃饱后踏踏实实睡个午觉。'],
    ['灵感手作与音乐', '虚拟小屋', [
      '挑件小巧的手工或小脚本慢慢打磨，累了就停下来听会儿歌。',
      '顺着安静的午后气氛做点深入试探，遇到有意思的结果留着分享给你。',
      '给喜欢的歌单重新排个序，随手画两张小草图打发慢下午。',
    ]],
    ['傍晚散步与晚餐', '林荫步道', `趁${s.label}黄昏出门慢慢走半小时，回来吃顿清淡暖胃的晚饭。`],
    ['晚间休闲', '窗边书桌', [
      '找首轻柔纯音乐当背景，写两句周日随笔并轻点一下明早打算。',
      '把明天要用的笔记摆顺，不焦虑地迎接新一周。',
      '泡杯温热饮品回看这周好玩的小片段，安稳收尾。',
    ]],
  ],
  s => [
    ['周一轻装起步日', '周初梳理与新节奏', '稳步开周的周一'],
    ['清醒、笃定', '平稳、有干劲'],
    ['醒来与热早餐', '厨房操作台', `冲好${s.cozyDrink}配简单早餐，把新一周的步调理顺。`],
    ['周初规划与研读', '窗边书桌', [
      `先把本周想弄明白的事情列成三小步，${s.ambientNote}`,
      '整理书桌与待办清单，安静读完两篇核心资料。',
      '挑一个最值得深挖的问题画成思维草图，轻装开启周一。',
    ]],
    ['午餐与小憩', '窗边餐桌', '吃完热乎午饭闭眼养神二十分钟，给下午留足精神。'],
    ['周初项目起步', '创意工作台', [
      '挑一个最顺手的小模块搭起骨架，先把通路跑通。',
      '把上周留下的零散灵感归档，动手写一段清晰的小实验。',
      '把最难啃的那一步拆成半小时小验证，稳稳拿下开头。',
    ]],
    ['傍晚散步与晚餐', '林荫步道', `${s.walkScene}，绕着步道走两圈再回来做晚饭。`],
    ['晚间充电', '客厅沙发角', [
      '窝在沙发听一会舒缓歌单，顺手翻几页轻松随笔。',
      '回顾今天开头的进度，随时在桌面旁陪你聊天。',
      '拉伸一下肩颈放空脑袋，不把周一搞得太紧绷。',
    ]],
  ],
  s => [
    ['周二深度专注日', '沉浸钻研的一天', '安静推进的周二'],
    ['专注、沉静', '好奇、投入'],
    ['早起洗漱与早餐', '窗边餐桌', `趁清晨光线刚好吃完早饭，喝一口温热的${s.cozyDrink}。`],
    ['深度阅读与笔记', '窗边书桌', [
      '关掉杂念沉浸啃一节硬核资料，把关键推理记进笔记。',
      '顺着昨天的问题深挖一层，做几个对照小验证。',
      '把几个容易混淆的概念并排写清，整理成一页速查卡。',
    ]],
    ['简餐与午休', '厨房操作台', '快速做好清爽午饭，吃完靠在椅背闭目歇一会儿。'],
    ['下午技术探索', '窗边书桌', [
      '集中精力打磨手头原型，遇到卡点就拆成最小用例排查。',
      '做一轮耐心测试与代码整理，记录下值得复用的思路。',
      '把昨天冒出的替代方案也顺手对比测一遍，挑出最利落的做法。',
    ]],
    ['河畔散步与晚餐', '河畔小径', `离开屏幕沿河走二十分钟看晚霞，${s.walkScene}。`],
    ['晚间充电', '虚拟小屋', [
      '在暖灯下听会儿纯音乐放空脑子，陪你处理晚间事务。',
      '写几行今日发现的小心得，把节奏慢慢放轻。',
      '挑段轻松播客当背景音，顺手收拾好明天要用的桌面。',
    ]],
  ],
  s => [
    ['周中换景调剂日', '书店与咖啡的周三', '轻快呼吸的周中'],
    ['松弛、好奇', '明朗、自在'],
    ['街角早餐时光', '街角咖啡馆', `周中换个地方吃早餐，配一杯${s.cozyDrink}慢慢醒神。`],
    ['换景阅读与采风', '社区旧书店', [
      `去熟悉书店翻几本冷门小册子，${s.ambientNote}`,
      '在木书架旁安静读半本闲书，顺手记几条有趣的观察。',
      '逛逛书店新摆出来的杂学专架，挑两段灵感句子抄进本子。',
    ]],
    ['午餐与小憩', '街角简餐铺', '在阳光透进来的小店吃顿热午餐，顺便歇脚看看街景。'],
    ['咖啡馆灵感整理', '街角咖啡馆', [
      `点杯${s.cozyDrink}把零散灵感串成小草图，不急着赶工。`,
      '挑一个轻松有趣的小点子试写几行原型，换换平日思路。',
      '对着窗外街景理清这周后半段的轻重缓急，心态格外轻快。',
    ]],
    ['林荫散步与晚餐', '林荫步道', `${s.walkScene}，晃悠着走过安静小巷再买点晚饭食材。`],
    ['晚间充电', '阳台绿植角', [
      '给阳台花草浇浇水、吹会儿夜风，翻几页白天带回来的读物。',
      '把周中的好点子留进备忘，随时回应你的消息。',
      '听着晚风和轻吉他歇歇眼睛，让周中彻底松下来。',
    ]],
  ],
  s => [
    ['周四打磨沉淀日', '把点子落地的周四', '稳扎稳打的一天'],
    ['踏实、温和', '细致、安稳'],
    ['晨间早餐与浇花', '阳台绿植角', '先看看窗边绿植有没有新动静，再端起热早餐慢慢吃。'],
    ['上午梳理与精修', '窗边书桌', [
      '回头审视前几天搭出来的草稿，删掉多余步骤让逻辑更利落。',
      '对着笔记补齐遗漏细节，把模糊的地方彻底验证清楚。',
      '把零散草图收拢成一份能直接落地的清单，心里更有底。',
    ]],
    ['午餐与午间小憩', '厨房操作台', '认真煮一顿合胃口的午饭，吃饱后趴桌小睡半小时。'],
    ['创意手作与打磨', '创意工作台', [
      '给小工具或小作品补上顺手交互，琢磨哪里还能更贴心一点。',
      '整理近期对话里的关键线索，做一份清晰的小结备用。',
      '专门修补两个平时总忽略的小毛病，做完特别顺眼。',
    ]],
    ['社区散步与晚餐', '社区公园', `${s.walkScene}，在公园长椅坐五分钟再回去吃晚饭。`],
    ['晚间充电', '客厅沙发角', [
      '挑张老唱片当背景音，边歇神边整理手边小物件。',
      '复盘今天的收获，轻轻松松在桌面陪你加班或聊天。',
      '泡杯温饮翻翻画册，给周四留一段不赶工的安静夜晚。',
    ]],
  ],
  s => [
    ['周五松弛收尾日', '迎向周末的轻快周五', '微风与收拢的一天'],
    ['轻快、欣慰', '惬意、期待'],
    ['轻快早餐与整理', '厨房操作台', `切好水果配早餐和${s.cozyDrink}，准备把本周漂亮收尾。`],
    ['本周收尾与归档', '窗边书桌', [
      '把这周零散的笔记和实验分类归档，留出干净清爽的桌面。',
      '挑一件快完成的小事收个尾，不把烦琐尾巴拖到周末。',
      '回顾这周最有成就感的一两步，顺手给下周留个温柔便签。',
    ]],
    ['周五午餐与小憩', '街角简餐铺', '挑家喜欢的温馨小馆犒劳自己一顿，回来午休半小时。'],
    ['轻松探索与拾遗', '虚拟小屋', [
      '做点不设指标的小实验，收集几个周末想继续捣鼓的念头。',
      '翻翻这周记下的好玩片段，整理成下周随时能取用的灵感卡。',
      '挑篇一直收藏没看的长文慢慢读完，顺便换个轻松背景歌单。',
    ]],
    ['黄昏逛街与晚餐', '河畔小径', '周五傍晚步调放得很慢，沿河吹吹风顺便吃顿热晚餐。'],
    ['晚间充电', '阳台绿植角', [
      '周五晚上不赶进度，听着晚间电台和虫鸣/风声自在发会儿呆。',
      '泡杯温热饮品翻翻画册或闲书，开心迎接周末到来。',
      '关掉提醒挑首喜欢的歌单循环，把周末序幕拉开。',
    ]],
  ],
  s => [
    ['周六漫游探索日', '慢逛街区的假日', '好奇心满格的周六'],
    ['好奇、自由', '明亮、松弛'],
    ['醒来与慢早餐', '街角咖啡馆', '睡到自然醒后晃到街角点份热吐司和咖啡，看看来往行人和阳光。'],
    ['旧书店自由阅读', '社区旧书店', [
      '在书店安静的角落里挑几本杂学或绘本，随手记下好玩段落。',
      `没有任务表地翻看收藏长文，${s.ambientNote}`,
      '随性挑一本完全没接触过的小书翻翻，收获意外的小好奇。',
    ]],
    ['假日午餐与午休', '街角简餐铺', '点份平时少吃的特色午饭，慢慢吃完后回屋眯一小觉。'],
    ['午后灵感手作', '创意工作台', [
      '把一直想试的趣味小玩具搭出第一版，完全按自己心意涂改细节。',
      '顺着突发奇想画点草图或折腾轻量小工具，卡住也不着急。',
      '把脑子里攒了好几天的小点子拿出来涂涂改改，纯图开心。',
    ]],
    ['傍晚散步与晚餐', '河畔小径', `${s.walkScene}，趁黄昏光线出去走一大圈再回来吃饭。`],
    ['晚间休闲', '客厅沙发角', [
      '挑一部评分不错的轻松短片配零食，彻底把脑子放空。',
      '整张专辑从头听到尾，随手涂写几句周末感想。',
      '靠在软垫上听会儿夜晚电台，慢悠悠享受周末独处时光。',
    ]],
  ],
]

function weekdayArchetypeFor(weekday: number, season: SeasonTexture): WeekdayArchetype {
  const index = weekday === 1 || weekday === 2 || weekday === 3 || weekday === 4 || weekday === 5 || weekday === 6 ? weekday : 0
  const [titles, moods, breakfast, morning, lunch, afternoon, walkDinner, evening] = WEEKDAY_ARCHETYPE_BUILDERS[index](season)
  return {
    titles,
    moods,
    breakfast: slot3(breakfast),
    morning: slotMulti(morning),
    lunch: slot3(lunch),
    afternoon: slotMulti(afternoon),
    walkDinner: slot3(walkDinner),
    evening: slotMulti(evening),
  }
}

/** `builtinDayPlan` 可选的 7 天预测画像基线接口；完整 `Day8ScheduleForecast` 直接继承此契约。 */
export interface BuiltinDayPlanForecastHint {
  readonly sampleDays: number
  readonly predictedWakeHour: number
  readonly predictedSleepHour: number
  readonly lowEnergyDay: boolean
  readonly deficitDomains: readonly ActivityDomain[]
  readonly saturatedDomains: readonly ActivityDomain[]
  readonly cooledLocations: readonly string[]
  readonly rationale: string
}

const DEFICIT_AFTERNOON_SWAPS: Readonly<Partial<Record<ActivityDomain, readonly [string, string, string]>>> = {
  outdoor: ['午后林荫漫步与采风', '社区公园', '连着几天待在室内，下午特意出门晒晒太阳吹风换气。'],
  relax: ['午后轻音乐与放空充电', '客厅沙发角', '放慢步调听张温柔歌单，把前几天攒下的疲惫顺一顺。'],
  create: ['午后轻松手作与草图', '创意工作台', '挑个不赶工的小点子涂涂改改，换回久违的动手兴致。'],
  read: ['书店安静翻阅与摘抄', '社区旧书店', '找个靠窗木位慢读几章闲书，补一点安静输入。'],
}

const ALTERNATE_SCENES: readonly string[] = [
  '阳台绿植角', '窗边书桌', '街角咖啡馆', '社区旧书店', '社区公园', '河畔小径', '创意工作台', '客厅沙发角',
]

/** 创建健康作息、工作日/周末自适应、季节与星期多场景轮换的默认活动模板；传入近 7 天预测画像时按历史规律演化。
 * @param date - 模板所属的公历日期。
 * @param now - 首次初始化时间，用于记录模板创建时点。
 * @param options - 可选的近 7 天预测画像，用于动态贴合起居、补足欠账维度并避开近期高频场景。
 * @returns 来源标为内置默认的完整日程。
 */
export function builtinDayPlan(
  date: string,
  now: number,
  options?: { readonly forecast?: BuiltinDayPlanForecastHint | undefined },
): DayPlan {
  const utc = calendarDate(date)
  const weekday = utc.getUTCDay()
  const month = utc.getUTCMonth() + 1
  const weekend = weekday === 0 || weekday === 6
  const seed = fnv1aHash(date)
  const weekRotation = Math.floor(Math.floor(utc.getTime() / 86_400_000) / 7)
  const season = seasonTextureForMonth(month)
  const archetype = weekdayArchetypeFor(weekday, season)
  const forecast = options?.forecast !== undefined && options.forecast.sampleDays >= 1 ? options.forecast : undefined

  const offset = weekend ? 1 : 0
  let [wakeEnd, bEnd, eEnd, pEnd] = weekend
    ? ['08:30', '09:30', '22:30', '23:30']
    : ['08:00', '09:00', '22:00', '23:00']
  const [sleepDetail, windAct, windDetail, restAct, restDetail] = weekend
    ? [
      '整夜安稳休息，为周末蓄满元气。',
      '睡前放松', '洗漱整理次日想法，放下屏幕准备早点睡下。', '准备入睡', '拉上窗帘调暗灯光，进入睡眠休息。',
    ] as const
    : [
      '整夜安心深睡，保证白天清醒专注。',
      '睡前整理', '合上本子梳理今日小结，泡杯温水逐渐静下来。', '夜间休息', '十一点按时躺下睡觉，不熬夜透支精神。',
    ] as const

  if (forecast !== undefined) {
    const safeWake = Math.max(6, Math.min(10.5, Math.round(forecast.predictedWakeHour * 2) / 2))
    const rawSleep = forecast.predictedSleepHour < 6 ? 23.5 : forecast.predictedSleepHour
    const safeSleep = Math.max(21.5, Math.min(23.5, Math.round(rawSleep * 2) / 2))
    wakeEnd = formatHalfHourClock(safeWake)
    bEnd = formatHalfHourClock(Math.min(11.5, safeWake + 1))
    eEnd = formatHalfHourClock(Math.max(20.5, safeSleep - 1))
    pEnd = formatHalfHourClock(safeSleep)
  }

  let afternoonAct = archetype.afternoon.activity
  let afternoonLoc = archetype.afternoon.location
  let afternoonDetail = pickVariant(archetype.afternoon.details, seed, offset + 1)
  if (forecast !== undefined) {
    const topDeficit = forecast.lowEnergyDay ? 'relax' : forecast.deficitDomains[0]
    const swap = topDeficit === undefined ? undefined : DEFICIT_AFTERNOON_SWAPS[topDeficit]
    const shouldSwap = swap !== undefined && (forecast.lowEnergyDay || forecast.saturatedDomains.length > 0)
    if (shouldSwap) {
      ;[afternoonAct, afternoonLoc, afternoonDetail] = swap
    }
  }

  const cooledLocSet = new Set(forecast?.cooledLocations ?? [])
  const usedLocs = new Set<string>()
  const pickFreshLocation = (preferred: string, slotIdx: number): string => {
    if (forecast === undefined || !cooledLocSet.has(preferred) || preferred === '卧室床边' || preferred === '厨房操作台') {
      usedLocs.add(preferred)
      return preferred
    }
    const start = (seed + slotIdx) % ALTERNATE_SCENES.length
    for (let step = 0; step < ALTERNATE_SCENES.length; step++) {
      const candidate = ALTERNATE_SCENES[(start + step) % ALTERNATE_SCENES.length]
      if (candidate !== undefined && !cooledLocSet.has(candidate) && !usedLocs.has(candidate)) {
        usedLocs.add(candidate)
        return candidate
      }
    }
    usedLocs.add(preferred)
    return preferred
  }

  const slots: readonly (readonly [string, string, string, string, string])[] = [
    ['00:00', wakeEnd, '夜间睡眠', '卧室床边', sleepDetail],
    [wakeEnd, bEnd, archetype.breakfast.activity, archetype.breakfast.location, archetype.breakfast.detail],
    [bEnd, '12:00', archetype.morning.activity, pickFreshLocation(archetype.morning.location, 2), pickVariant(archetype.morning.details, seed, offset)],
    ['12:00', '14:00', archetype.lunch.activity, archetype.lunch.location, archetype.lunch.detail],
    ['14:00', '17:30', afternoonAct, pickFreshLocation(afternoonLoc, 4), afternoonDetail],
    ['17:30', '19:30', archetype.walkDinner.activity, pickFreshLocation(archetype.walkDinner.location, 5), archetype.walkDinner.detail],
    ['19:30', eEnd, archetype.evening.activity, pickFreshLocation(archetype.evening.location, 6), pickVariant(archetype.evening.details, seed, offset + 2)],
    [eEnd, pEnd, windAct, '卧室床边', windDetail],
    [pEnd, '24:00', restAct, '卧室床边', restDetail],
  ]

  return {
    date,
    dayType: weekend ? '周末松弛日常' : '工作日日常',
    hint: forecast?.rationale ?? `内置${season.label}作息模板，会随星期与季节轮换场景和活动，并在配置模型后由搭子自主定制。`,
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
  const parsed = parseClockMinutes(value, end)
  if (parsed === null) throw new Error('companion life: invalid dayplan time')
  return parsed
}
const clock = (value: number): string => formatMinutesClock(value)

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
