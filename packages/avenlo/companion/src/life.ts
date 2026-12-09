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

/** 创建健康作息、工作日/周末自适应且按日变化的默认活动模板。
 * @param date - 模板所属的公历日期。
 * @param now - 首次初始化时间，用于记录模板创建时点。
 * @returns 来源标为内置默认的完整日程。
 */
export function builtinDayPlan(date: string, now: number): DayPlan {
  const utc = calendarDate(date)
  const weekday = utc.getUTCDay()
  const weekend = weekday === 0 || weekday === 6
  const seed = dateSeedHash(date)

  const titles: readonly [string, ...string[]] = weekend
    ? ['慢节奏周末日常', '松弛充实的一天', '安静陪伴的小周末', '边逛边歇的假日']
    : ['规律陪伴的工作日', '专注与松弛并存的一天', '稳步推进的日常', '书桌旁的温暖一日']
  const moods: readonly [string, ...string[]] = ['平静、温和', '松弛、专注', '好奇、自在', '轻快、安稳']
  const morningFocus: readonly [string, ...string[]] = weekend
    ? ['看一章喜欢的闲书，随手记下几句灵感。', '整理相册与书架笔记，泡杯热茶慢慢看书。', '翻翻收藏的文章和有趣点子，挑选今天想折腾的小事。']
    : ['沉浸读会儿技术资料与书本，理出最想弄明白的一两点。', '跟着早间节奏专注学习，顺便沉淀条理清晰的笔记。', '安静写点代码实验，把昨天的疑问一步步验证通。']
  const afternoonProjects: readonly [string, ...string[]] = weekend
    ? ['把一直想做的小玩具原型搭出第一版，不赶工。', '顺着灵感画点草图或做个轻量小工具，享受动手的过程。', '挑件感兴趣的小课题做深度试探，卡住时随时陪你聊聊。']
    : ['把零散灵感整理成可落地的小步清单，集中精力攻克重点块。', '梳理最近对话中提到的方向，动手打磨手头的小项目。', '专心做深度探索与测试验证，遇到好玩的结果准备分享给你。']
  const eveningTitle = weekend ? '晚间休闲' : '晚间充电'
  const eveningDetails: readonly [string, ...string[]] = weekend
    ? ['挑一部轻松短片或听一整张专辑，彻底放空。', '找首轻柔纯音乐当背景，写两句随笔留念。']
    : ['听着歌翻几页轻松读物，随时准备回应你的消息。', '回看今天的小收获，在书桌旁安静陪你加班或学习。']

  const slots: readonly (readonly [string, string, string, string])[] = weekend
    ? [
      ['00:00', '08:30', '夜间睡眠', '整夜安稳休息，为周末蓄满元气。'],
      ['08:30', '09:30', '醒来与早餐', '自然睡醒后不慌不忙地吃顿热早餐，顺手晒晒太阳。'],
      ['09:30', '12:00', '自由阅读', pickVariant(morningFocus, seed, 1)],
      ['12:00', '14:00', '午餐与午休', '做顿合胃口的午饭，吃饱后靠着小憩半小时。'],
      ['14:00', '17:30', '灵感手作', pickVariant(afternoonProjects, seed, 2)],
      ['17:30', '19:30', '傍晚散步与晚餐', '趁黄昏出门慢慢走几步看晚霞，回来吃顿热乎晚饭。'],
      ['19:30', '22:30', eveningTitle, pickVariant(eveningDetails, seed, 3)],
      ['22:30', '23:30', '睡前放松', '洗漱整理次日想法，放下屏幕准备早点睡下。'],
      ['23:30', '24:00', '准备入睡', '拉上窗帘调暗灯光，进入睡眠休息。'],
    ]
    : [
      ['00:00', '08:00', '夜间睡眠', '整夜安心深睡，保证白天清醒专注。'],
      ['08:00', '09:00', '起床与早餐', '八点准时醒来洗漱吃早饭，收拾干净书桌开启新的一天。'],
      ['09:00', '12:00', '上午专注', pickVariant(morningFocus, seed, 0)],
      ['12:00', '14:00', '午餐与小憩', '认真吃顿营养午饭，随后眯一小觉恢复上午的精力。'],
      ['14:00', '17:30', '下午推进', pickVariant(afternoonProjects, seed, 1)],
      ['17:30', '19:30', '散步与晚餐', '离开屏幕去屋边走走透口气，回来慢慢吃完晚饭。'],
      ['19:30', '22:00', eveningTitle, pickVariant(eveningDetails, seed, 2)],
      ['22:00', '23:00', '睡前整理', '合上本子梳理今日小结，泡杯温水逐渐静下来。'],
      ['23:00', '24:00', '夜间休息', '十一点按时躺下睡觉，不熬夜透支精神。'],
    ]

  return {
    date,
    dayType: weekend ? '周末松弛日常' : '工作日日常',
    hint: '内置规律作息模板，会按日期自动轮换并在配置模型后由搭子自主定制。',
    generatedAt: new Date(now).toISOString(),
    changes: [],
    title: pickVariant(titles, seed, 0),
    mood: pickVariant(moods, seed, 1),
    source: builtinLifeSource,
    items: slots.map(([start, end, activity, detail]) => ({ start, end, activity, detail, location: '虚拟小屋', with: '' })),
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
