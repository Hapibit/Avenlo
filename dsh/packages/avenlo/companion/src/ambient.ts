/** 搭子零 Token 快层实时日常推演（只读纯计算，不推进状态或写盘）。 */
import { builtinDayPlan, type DayPlan, type DiaryEntry, type HomeSchedule, type PromiseItem } from './life.ts'
import type { BodyOverview } from './body-state.ts'
import { forecastDaySchedule, type Day8ScheduleForecast, type ForecastBodyInput } from './schedule-forecast.ts'
import {
  classifyCompanionMoodTone,
  dayEndMs,
  fnv1aHash,
  formatMinutesClock,
  isCompanionLifeVisible,
  isCompanionPromiseVisible,
  isNapActivityText,
  isNightSleepActivityText,
  isSafeRoleText,
  localDay,
  parseClockMinutes,
  pickDefined,
} from './shared.ts'
import type { CompanionAmbientNow, CompanionAmbientPromiseItem, CompanionAmbientTimelineItem } from './types.ts'

/** `computeAmbientNow` 所需的最小生活切片输入（兼容完整 `LifeOverview` 与零全量克隆切片）。 */
export interface AmbientLifeInput {
  readonly today: DayPlan | null
  readonly tomorrow?: DayPlan | null
  readonly history?: readonly DayPlan[]
  readonly schedule: HomeSchedule
  readonly diary?: readonly DiaryEntry[]
  readonly promises?: readonly PromiseItem[]
  readonly latestDiaryMoodLabel?: string
  readonly duePromises?: readonly CompanionAmbientPromiseItem[]
}

/** `computeAmbientNow` 所需的最小身体投影输入（兼容完整 `BodyOverview` 与轻量 `BodyCueSummary`）。 */
export interface AmbientBodyInput {
  readonly phase: BodyOverview['phase']
  readonly symptoms: readonly string[]
  readonly derived: BodyOverview['derived']
  readonly physical: Pick<BodyOverview['physical'], 'sleepiness' | 'sleeping' | 'sleepMode'>
}

const defaultFallbackScene = '窗边书桌'

interface QuantizedBodyCue {
  readonly phase: BodyOverview['phase']
  readonly hasSymptoms: boolean
  readonly sleepy: boolean
  readonly lowEnergy: boolean
  readonly irritable: boolean
}

interface AmbientLifeCue {
  readonly hasDuePromises: boolean
  readonly diaryTone: 'need_soft' | 'upbeat' | ''
}

function quantizeBodySignals(body: AmbientBodyInput): QuantizedBodyCue {
  const energy = body.derived.find(metric => metric.key === 'energy')?.value ?? 60
  const irritability = body.derived.find(metric => metric.key === 'irritability')?.value ?? 0
  return {
    phase: body.phase,
    hasSymptoms: body.symptoms.length > 0,
    sleepy: body.physical.sleepiness >= 0.65,
    lowEnergy: energy < 35,
    irritable: irritability >= 60,
  }
}

function classifyDiaryTone(moodLabel: string): AmbientLifeCue['diaryTone'] {
  const tone = classifyCompanionMoodTone(moodLabel)
  return tone === 'fatigue' ? 'need_soft' : tone === 'positive' ? 'upbeat' : ''
}

function buildForecastBodyFromAmbient(body: AmbientBodyInput): ForecastBodyInput {
  const energy = body.derived.find(metric => metric.key === 'energy')?.value
  const valence = body.derived.find(metric => metric.key === 'valence')?.value
  const irritability = body.derived.find(metric => metric.key === 'irritability')?.value
  return {
    enabled: true,
    phase: body.phase,
    symptoms: body.symptoms,
    energy,
    valence,
    irritability,
  }
}

function subtractOccupiedSpans(
  span: readonly [number, number],
  occupied: readonly { readonly startMin: number; readonly endMin: number }[],
): [number, number][] {
  let pieces: [number, number][] = [[span[0], span[1]]]
  for (const item of occupied) {
    const next: [number, number][] = []
    for (const [s, e] of pieces) {
      if (item.endMin <= s || item.startMin >= e) {
        next.push([s, e])
      } else {
        if (item.startMin > s) next.push([s, item.startMin])
        if (item.endMin < e) next.push([item.endMin, e])
      }
    }
    pieces = next
    if (pieces.length === 0) break
  }
  return pieces.filter(([s, e]) => e - s > 0)
}

function extractAmbientLifeCue(
  overview: AmbientLifeInput,
  day: string,
  duePromises: readonly CompanionAmbientPromiseItem[],
  sessionId?: string,
): AmbientLifeCue {
  if (overview.latestDiaryMoodLabel !== undefined) {
    return {
      hasDuePromises: duePromises.length > 0,
      diaryTone: classifyDiaryTone(overview.latestDiaryMoodLabel),
    }
  }
  let latestDiaryMood = ''
  let latestDiaryDate = ''
  let latestCreatedAt = -1
  for (const entry of overview.diary ?? []) {
    if (!isCompanionLifeVisible(entry.source, entry.visibility, sessionId)) continue
    if (entry.date > day) continue
    if (entry.date > latestDiaryDate || (entry.date === latestDiaryDate && entry.createdAt > latestCreatedAt)) {
      latestDiaryDate = entry.date
      latestDiaryMood = entry.moodLabel
      latestCreatedAt = entry.createdAt
    }
  }
  return {
    hasDuePromises: duePromises.length > 0,
    diaryTone: classifyDiaryTone(latestDiaryMood),
  }
}

function pickSceneLocation(
  blockText: string,
  day: string,
  index: number,
  bodyCue: QuantizedBodyCue,
  cooledLocations?: ReadonlySet<string>,
): string {
  const hash = (fnv1aHash(day) + index) >>> 0
  const pick = (choices: readonly [string, ...string[]]): string => {
    const preferred = choices[hash % choices.length] ?? choices[0]
    if (cooledLocations === undefined || cooledLocations.size === 0 || !cooledLocations.has(preferred)) {
      return preferred
    }
    const fresh = choices.filter(loc => !cooledLocations.has(loc))
    if (fresh.length === 0) return preferred
    return fresh[hash % fresh.length] ?? preferred
  }
  if (isNightSleepActivityText(blockText)) {
    return pick(['卧室床边', '虚拟小屋'])
  }
  if (isNapActivityText(blockText)) {
    return pick(['客厅沙发角', '卧室床边', '阳台绿植角'])
  }
  if (/散步|出门|走走|逛/u.test(blockText)) {
    if (bodyCue.lowEnergy || bodyCue.sleepy || (bodyCue.hasSymptoms && (bodyCue.phase === 'period' || bodyCue.phase === 'pms'))) {
      return pick(['阳台绿植角', '林荫步道'])
    }
    return pick(['林荫步道', '河畔小径', '社区公园', '街角咖啡馆'])
  }
  if (/早餐|早饭|午餐|午饭|晚餐|晚饭|吃饭|简餐|餐桌/u.test(blockText)) {
    if (bodyCue.lowEnergy || bodyCue.hasSymptoms) {
      return pick(['厨房操作台', '窗边餐桌'])
    }
    return pick(['厨房操作台', '窗边餐桌', '街角简餐铺', '街角咖啡馆'])
  }
  if (/读|书|学|写|整理|项目|灵感|探索|梳理|专注/u.test(blockText)) {
    if (bodyCue.sleepy || bodyCue.lowEnergy) {
      return pick(['客厅沙发角', '阳台绿植角', '窗边书桌'])
    }
    if (bodyCue.irritable) {
      return pick(['街角咖啡馆', '阳台绿植角', '社区旧书店'])
    }
    return pick(['窗边书桌', '社区旧书店', '街角咖啡馆', '创意工作台', '阳台绿植角'])
  }
  if (/休闲|放松|充电|听歌|音乐|洗漱|发呆|收拾/u.test(blockText)) {
    return pick(['客厅沙发角', '阳台绿植角', '窗边书桌', '虚拟小屋'])
  }
  return pick(['窗边书桌', '阳台绿植角', '客厅沙发角', '社区旧书店', '街角咖啡馆', '林荫步道'])
}

function pickFallbackMoment(
  day: string,
  hour: number,
  bodyCue: QuantizedBodyCue,
): { readonly activity: string; readonly location: string } {
  if (bodyCue.sleepy || bodyCue.lowEnergy) {
    return { activity: '靠着听轻音乐歇一会儿', location: '客厅沙发角' }
  }
  if (bodyCue.irritable) {
    return { activity: '去阳台吹风顺顺心情', location: '阳台绿植角' }
  }
  const pool: readonly [
    { readonly activity: string; readonly location: string },
    ...{ readonly activity: string; readonly location: string }[],
  ] = [
    { activity: '在窗边翻几页闲书', location: '窗边书桌' },
    { activity: '在阳台照料绿植吹吹风', location: '阳台绿植角' },
    { activity: '在客厅听会儿轻音乐', location: '客厅沙发角' },
    { activity: '在厨房泡杯热茶歇口气', location: '厨房操作台' },
  ]
  const index = ((fnv1aHash(day) + hour) >>> 0) % pool.length
  return pool[index] ?? pool[0]
}

const routineFlavorVariants: Readonly<Record<string, readonly string[]>> = {
  睡前休闲: ['睡前翻会儿书，收拾小屋。', '听点轻音乐，准备歇下。', '把桌面归置整洁，放松片刻。'],
  睡前整理: ['梳理今天的小收获，准备按时休息。', '调暗台灯收拾书桌，慢慢静下来。', '喝口温水合上笔记，准备早点睡。'],
  睡前放松: ['洗漱整理次日想法，准备安稳入睡。', '听点助眠轻音乐，让大脑慢慢降温。', '归置好手边物品，迎接安静夜晚。'],
  早餐与整理: ['吃点热早餐，顺手整理桌面。', '喝杯温水吃早饭，给绿植浇水。', '慢慢吃早饭，开启今天的小节奏。'],
  起床与早餐: ['准时醒来喝杯温水，认真吃完热早饭。', '拉开窗帘呼吸新鲜空气，慢慢吃早餐。', '收拾干净桌面，趁着清晨精神头起步。'],
  醒来与早餐: ['周末睡到自然醒，不慌不忙吃份早饭。', '晒晒早晨的阳光，舒舒服服吃早餐。', '沏壶热茶配早餐，开启松弛的一天。'],
  读书: ['看会儿感兴趣的书，记下零星想法。', '挑本书读上几页，顺便记笔记。', '安静读会儿书，琢磨几个有意思的念头。'],
  上午专注: ['趁上午精力最足专注学习，梳理笔记脉络。', '沉浸读点深度资料，顺手验证几个小点子。', '在安静书桌前稳步推进早上计划的事。'],
  自由阅读: ['看一章喜欢的闲书，随手记几句灵感。', '翻翻收藏的长文，挑有趣的小点琢磨会儿。', '伴着早茶安静阅读，不赶进度。'],
  午餐与小憩: ['吃完午饭闭眼小憩一会儿。', '吃顿简餐，留一段安静午休。', '午饭后靠着歇歇神，晒会太阳。'],
  午餐与午休: ['吃过合胃口的午饭，踏实小睡半小时。', '午饭后放空走走神，给下午攒足精神。', '慢吞吞吃完午餐，安静午休片刻。'],
  项目整理: ['翻看灵感清单，理一理手头小项目。', '整理待探索的小问题与笔记。', '挑一个小想法试着推进一步。'],
  下午推进: ['把灵感拆成可落地的一小步，动手试做。', '专注打磨手头小项目，整理阶段结果。', '做点验证测试，卡住了也随时能一起讨论。'],
  灵感手作: ['选个一直想尝试的小点子，慢慢搭个原型。', '顺着兴趣画点草图或折腾有趣的小工具。', '不受催促地打磨小作品，享受动手乐趣。'],
  散步: ['沿着林荫小路散散步，透口气。', '出门走走换换脑子，看看天色。', '绕着安静街区溜达一圈，舒展下筋骨。'],
  散步与晚餐: ['离开屏幕出门溜达半小时，回来吃顿热晚饭。', '看看傍晚的天色换换脑子，再安心享用晚餐。', '散完步回来收拾餐桌，舒舒服服吃晚饭。'],
  傍晚散步与晚餐: ['趁黄昏光影出门散步，回来做顿顺口晚饭。', '沿着熟悉小路吹会儿晚风，晚上吃好一点。', '晃悠完一圈回来洗漱吃饭，惬意得很。'],
  晚餐与收拾: ['做顿简单晚饭，收拾完餐桌。', '吃过晚饭溜达两步，归置桌面。', '慢慢吃晚餐，洗净杯碗擦净桌面。'],
  自由休闲: ['听听音乐或者看看闲书，不赶时间。', '写点随手记，陪着发会儿呆。', '挑首舒缓的歌单，随意歇着。'],
  晚间充电: ['听点喜欢的歌翻翻闲书，随时陪你说话。', '做点轻松不费神的事，把节奏慢下来。', '梳理今日收获，顺便陪着你在屏幕旁忙一会儿。'],
  晚间休闲: ['挑一部短片或听整张唱片，惬意放空。', '边听歌边随手涂写几笔，享受晚间清净。', '不设目标地歇歇神，让夜晚轻柔收尾。'],
}

function hourToClock(hour: number): string {
  return formatMinutesClock(hour * 60)
}

function classifyResting(title: string, kind: CompanionAmbientTimelineItem['kind'], spanMinutes: number, minuteOfDay: number, body: AmbientBodyInput): 'awake' | 'nap' | 'sleep' {
  if (body.physical.sleeping) {
    return body.physical.sleepMode === 'nap' ? 'nap' : 'sleep'
  }
  if (isNapActivityText(title)) return 'nap'
  if (isNightSleepActivityText(title)) return 'sleep'
  if (kind === 'rest') {
    if (spanMinutes <= 180 && minuteOfDay >= 11 * 60 && minuteOfDay <= 16 * 60) return 'nap'
    return 'sleep'
  }
  return 'awake'
}

function pickPlanForDay(overview: AmbientLifeInput, day: string, sessionId?: string): DayPlan | null {
  for (const plan of [overview.today, overview.tomorrow ?? null, ...(overview.history ?? [])]) {
    if (plan !== null && plan.date === day && plan.items.length > 0 && isCompanionLifeVisible(plan.source, plan.visibility, sessionId)) {
      return plan
    }
  }
  return null
}

const genericDailyFlavors: readonly string[] = [
  '步调轻缓一点',
  '顺手留个小记',
  '挑件小事专心做',
  '慢慢晃悠一会儿',
  '换个舒服的姿势',
]

function varyTitle(
  title: string,
  day: string,
  index: number,
  bodyCue: QuantizedBodyCue,
  lifeCue: AmbientLifeCue,
): string {
  const trimmed = title.trim()
  if (trimmed.length === 0) return trimmed
  const hash = (fnv1aHash(day) + index) >>> 0
  if (!isNightSleepActivityText(trimmed)) {
    if (bodyCue.sleepy || bodyCue.lowEnergy) {
      const gentleChoices = isNapActivityText(trimmed)
        ? ['安心多歇一会儿', '盖好薄毯闭眼养神']
        : /散步|出门/u.test(trimmed)
          ? ['放缓步子就近透口气', '只在阳台吹风活动下']
          : ['放慢节奏温和推进', '挑轻省的一步慢慢做']
      const picked = gentleChoices[hash % gentleChoices.length] ?? gentleChoices[0]
      return `${trimmed}（${picked}）`
    }
    if (bodyCue.irritable) {
      const calmChoices = ['先换个开阔角落顺顺心气', '放慢语速和步调歇一歇']
      const picked = calmChoices[hash % calmChoices.length] ?? calmChoices[0]
      return `${trimmed}（${picked}）`
    }
    if (bodyCue.hasSymptoms && (bodyCue.phase === 'period' || bodyCue.phase === 'pms')) {
      const careChoices = ['抱杯温水少耗神多照顾自己', '把节奏放轻，随时留出歇息空档']
      const picked = careChoices[hash % careChoices.length] ?? careChoices[0]
      return `${trimmed}（${picked}）`
    }
  }
  const variants = routineFlavorVariants[trimmed]
  let base = trimmed
  if (variants !== undefined && variants.length > 0) {
    const picked = variants[hash % variants.length]
    base = picked === undefined ? trimmed : `${trimmed}（${picked}）`
  } else {
    const flavor = genericDailyFlavors[hash % genericDailyFlavors.length]
    base = flavor === undefined ? trimmed : `${trimmed} · ${flavor}`
  }
  if (!isNightSleepActivityText(trimmed) && !isNapActivityText(trimmed)) {
    if (lifeCue.hasDuePromises && index % 3 === 1) {
      return `${base} · 记着今日小约定`
    }
    if (lifeCue.diaryTone === 'need_soft' && index % 3 === 2) {
      return `${base} · 步调再温和些`
    }
    if (lifeCue.diaryTone === 'upbeat' && index % 3 === 2) {
      return `${base} · 带着好兴致`
    }
  }
  return base
}

function synthesizeRoutineTimeline(
  overview: AmbientLifeInput,
  day: string,
  now: number,
  bodyCue: QuantizedBodyCue,
  lifeCue: AmbientLifeCue,
  sessionId?: string,
  forecast?: Day8ScheduleForecast,
): CompanionAmbientTimelineItem[] {
  const { schedule } = overview
  const useSchedule = isCompanionLifeVisible(schedule.source, schedule.visibility, sessionId)
  const cooledLocations = forecast !== undefined && forecast.cooledLocations.length > 0
    ? new Set(forecast.cooledLocations)
    : undefined
  const entries: { startMin: number; endMin: number; title: string; location: string; kind: CompanionAmbientTimelineItem['kind'] }[] = []

  if (useSchedule) {
    for (const [idx, block] of schedule.blocks.entries()) {
      const startMin = Math.round(block.start * 60)
      const endMin = Math.round(block.end * 60)
      if (endMin <= startMin || startMin < 0 || endMin > 1440) continue
      const title = varyTitle(block.text, day, idx, bodyCue, lifeCue)
      const kind: CompanionAmbientTimelineItem['kind'] = isNightSleepActivityText(block.text) || isNapActivityText(block.text) ? 'rest' : 'routine'
      const location = pickSceneLocation(block.text, day, idx, bodyCue, cooledLocations)
      entries.push({ startMin, endMin, title, location, kind })
    }

    // 根据作息睡眠起止按差集裁剪并补全夜间休息时段，支持跨午夜作息（如 01:00–09:00）零空白。
    const wakeMin = Math.round((forecast?.sampleDays ? forecast.predictedWakeHour : schedule.wakeHour) * 60)
    const rawSleepHour = forecast?.sampleDays ? forecast.predictedSleepHour : schedule.sleepHour
    const sleepMin = Math.round((rawSleepHour === 24 ? 0 : rawSleepHour) * 60)
    const sleepSpans: readonly [number, number][] = sleepMin === wakeMin
      ? []
      : sleepMin < wakeMin
        ? [[sleepMin, wakeMin]]
        : [[sleepMin, 1440], [0, wakeMin]]

    const occupied = [...entries]
    for (const span of sleepSpans) {
      if (span[1] - span[0] <= 0) continue
      for (const [s, e] of subtractOccupiedSpans(span, occupied)) {
        entries.push({ startMin: s, endMin: e, title: '睡眠休息', location: '卧室床边', kind: 'rest' })
      }
    }
    if (sleepMin > 0 && sleepMin < wakeMin) {
      const covered = [...entries]
      for (const nightSpan of [[0, sleepMin], [23 * 60, 1440]] as const) {
        for (const [s, e] of subtractOccupiedSpans(nightSpan, covered)) {
          entries.push({ startMin: s, endMin: e, title: '晚间自由时光', location: '客厅窗边', kind: 'routine' })
        }
      }
    }
  }

  if (entries.length === 0) {
    const fallback = builtinDayPlan(day, now, forecast === undefined ? undefined : { forecast })
    return fallback.items.map((item, idx) => ({
      title: varyTitle(item.activity, day, idx, bodyCue, lifeCue),
      location: item.location || pickSceneLocation(item.activity, day, idx, bodyCue, cooledLocations),
      start: item.start,
      end: item.end,
      kind: isNightSleepActivityText(item.activity) || isNapActivityText(item.activity) ? 'rest' : 'routine',
      active: false,
    }))
  }

  entries.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin)
  return entries.map(item => ({
    title: item.title.slice(0, 60),
    location: item.location,
    start: hourToClock(item.startMin / 60),
    end: hourToClock(item.endMin / 60),
    kind: item.kind,
    active: false,
  }))
}

function buildDuePromises(overview: AmbientLifeInput, endOfDayMs: number, sessionId?: string): CompanionAmbientPromiseItem[] {
  if (overview.duePromises !== undefined) {
    return [...overview.duePromises]
  }
  return (overview.promises ?? [])
    .filter(item => item.status === 'pending' && (item.dueAt === 0 || item.dueAt <= endOfDayMs)
      && isCompanionPromiseVisible(item, sessionId))
    .sort((a, b) => {
      const aDated = a.dueAt > 0 ? 0 : 1
      const bDated = b.dueAt > 0 ? 0 : 1
      if (aDated !== bDated) return aDated - bDated
      if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt
      return a.createdAt - b.createdAt
    })
    .slice(0, 2)
    .map(item => ({
      id: item.id,
      text: item.text.slice(0, 80),
      dueAt: item.dueAt,
      ...pickDefined({
        targetDate: item.dueAt > 0 ? localDay(item.dueAt) : undefined,
      }),
    }))
}

function clipSummary(value: string, maxChars = 190): string {
  const chars = Array.from(value.replace(/[\r\n\t]+/gu, ' ').trim())
  return chars.length <= maxChars ? chars.join('') : `${chars.slice(0, maxChars - 1).join('')}…`
}

/**
 * 纯只读推演搭子此刻的模拟日常状态、当前时间轴与临期约定。
 * 同时间段内保持输出稳定以维持模型提示前缀缓存；绝不推进物理时间或写入任何磁盘文件。
 * @param overview - 已读取的生活概览快照或轻量日常切片。
 * @param body - 同一时间点的模拟生理快照或轻量体感摘要。
 * @param now - 可选计算时间（Unix 毫秒），默认当前系统时间。
 * @param sessionId - 可选根会话标识；传入时按会话可见性过滤计划、作息与约定。
 * @returns 有界且标明 `simulated: true` 的此刻日常视图。
 */
export function computeAmbientNow(
  overview: AmbientLifeInput,
  body: AmbientBodyInput,
  now = Date.now(),
  sessionId?: string,
): CompanionAmbientNow {
  const safeNow = Number.isFinite(now) ? now : Date.now()
  const date = new Date(safeNow)
  const day = localDay(safeNow)
  const minuteOfDay = date.getHours() * 60 + date.getMinutes()
  const plan = pickPlanForDay(overview, day, sessionId)
  const bodyCue = quantizeBodySignals(body)
  const duePromises = buildDuePromises(overview, dayEndMs(safeNow), sessionId)
  const lifeCue = extractAmbientLifeCue(overview, day, duePromises, sessionId)

  const visibleHistory = plan === null && overview.history !== undefined && overview.history.length > 0
    ? overview.history.filter(item =>
      item.date < day
      && isCompanionLifeVisible(item.source, item.visibility, sessionId)
      && isSafeRoleText([item.title, item.mood, ...item.items.flatMap(slot => [slot.activity, slot.location, slot.detail])]))
    : []
  const safeFallbackDiaries = overview.diary?.filter(entry =>
    entry.date < day
    && isCompanionLifeVisible(entry.source, entry.visibility, sessionId)
    && isSafeRoleText([entry.text, entry.moodLabel]))
  const safeFallbackPromises = overview.promises?.filter(item =>
    isCompanionPromiseVisible(item, sessionId)
    && isSafeRoleText([item.text]))
  const fallbackForecast = visibleHistory.length > 0
    ? forecastDaySchedule({
      targetDate: day,
      schedule: overview.schedule,
      recentPlans: visibleHistory,
      recentDiaries: safeFallbackDiaries,
      promises: safeFallbackPromises,
      body: buildForecastBodyFromAmbient(body),
    })
    : undefined

  const rawTimeline: CompanionAmbientTimelineItem[] = plan !== null
    ? plan.items.map((item, idx) => ({
      title: item.activity.slice(0, 60),
      location: item.location || pickSceneLocation(item.activity, day, idx, bodyCue),
      start: item.start,
      end: item.end,
      kind: isNightSleepActivityText(item.activity) || isNapActivityText(item.activity) ? 'rest' : 'plan',
      active: false,
    }))
    : synthesizeRoutineTimeline(overview, day, safeNow, bodyCue, lifeCue, sessionId, fallbackForecast)

  let currentIndex = -1
  let currentSpan = 60
  for (let i = 0; i < rawTimeline.length; i++) {
    const item = rawTimeline[i]
    if (item === undefined) continue
    const startMin = parseClockMinutes(item.start, false)
    const endMin = parseClockMinutes(item.end, true)
    if (startMin !== null && endMin !== null && minuteOfDay >= startMin && minuteOfDay < endMin) {
      currentIndex = i
      currentSpan = endMin - startMin
      break
    }
  }

  const timeline = rawTimeline.map((item, idx) => (idx === currentIndex ? { ...item, active: true } : item))
  const current = currentIndex >= 0 ? timeline[currentIndex] : undefined
  const fallbackMoment = pickFallbackMoment(day, date.getHours(), bodyCue)
  const activity = current?.title ?? (body.physical.sleeping ? '睡眠休息' : fallbackMoment.activity)
  const location = current?.location || (body.physical.sleeping ? '卧室床边' : (fallbackMoment.location || defaultFallbackScene))
  const start = current?.start ?? hourToClock(date.getHours())
  const end = current?.end ?? hourToClock(date.getHours() + 1)
  const resting = current !== undefined
    ? classifyResting(current.title, current.kind, currentSpan, minuteOfDay, body)
    : (body.physical.sleeping ? (body.physical.sleepMode === 'nap' ? 'nap' : 'sleep') : 'awake')
  const restingNote = resting === 'sleep' ? '睡着了' : resting === 'nap' ? '小憩中' : ''
  const summary = clipSummary(`${activity}${location ? ` · ${location}` : ''}${restingNote ? ` · ${restingNote}` : ''}`)

  return {
    simulated: true,
    activity,
    location,
    start,
    end,
    resting,
    duePromises,
    timeline,
    summary,
  }
}
