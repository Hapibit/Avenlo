/** 搭子零 Token 快层实时日常推演（只读纯计算，不推进状态或写盘）。 */
import { builtinDayPlan, type DayPlan, type LifeOverview } from './life.ts'
import type { BodyOverview } from './body-state.ts'
import type { CompanionAmbientNow, CompanionAmbientPromiseItem, CompanionAmbientTimelineItem } from './types.ts'

const defaultLocation = '虚拟小屋'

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
  散步: ['在虚拟小屋周边散散步，透口气。', '出门走走换换脑子，看看天色。', '沿着安静小路溜达一圈，舒展下筋骨。'],
  散步与晚餐: ['离开屏幕出门溜达半小时，回来吃顿热晚饭。', '看看傍晚的天色换换脑子，再安心享用晚餐。', '散完步回来收拾餐桌，舒舒服服吃晚饭。'],
  傍晚散步与晚餐: ['趁黄昏光影出门散步，回来做顿顺口晚饭。', '沿着熟悉小路吹会儿晚风，晚上吃好一点。', '晃悠完一圈回来洗漱吃饭，惬意得很。'],
  晚餐与收拾: ['做顿简单晚饭，收拾完餐桌。', '吃过晚饭溜达两步，归置桌面。', '慢慢吃晚餐，洗净杯碗擦净桌面。'],
  自由休闲: ['听听音乐或者看看闲书，不赶时间。', '写点随手记，陪着发会儿呆。', '挑首舒缓的歌单，随意歇着。'],
  晚间充电: ['听点喜欢的歌翻翻闲书，随时陪你说话。', '做点轻松不费神的事，把节奏慢下来。', '梳理今日收获，顺便陪着你在屏幕旁忙一会儿。'],
  晚间休闲: ['挑一部短片或听整张唱片，惬意放空。', '边听歌边随手涂写几笔，享受晚间清净。', '不设目标地歇歇神，让夜晚轻柔收尾。'],
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function localDay(now: number): string {
  const date = new Date(now)
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function dayEndMs(now: number): number {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
}

function dayHash(day: string): number {
  let hash = 2166136261
  for (let i = 0; i < day.length; i++) {
    hash ^= day.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function parseClockMinutes(clock: string, isEnd = false): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(clock.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59 || hour > 24 || (hour === 24 && (!isEnd || minute !== 0))) {
    return null
  }
  return hour * 60 + minute
}

function hourToClock(hour: number): string {
  const total = Math.max(0, Math.min(24 * 60, Math.round(hour * 60)))
  const hh = Math.floor(total / 60)
  const mm = total % 60
  return `${pad2(hh)}:${pad2(mm)}`
}

function isSleepText(text: string): boolean {
  return /睡觉|睡眠|入睡|熬夜|睡觉中|睡着|就寝/u.test(text)
}

function isNapText(text: string): boolean {
  return /小憩|午睡|午休/u.test(text)
}

function classifyResting(title: string, kind: CompanionAmbientTimelineItem['kind'], spanMinutes: number, minuteOfDay: number, body: BodyOverview): 'awake' | 'nap' | 'sleep' {
  if (body.physical.sleeping) {
    return body.physical.sleepMode === 'nap' ? 'nap' : 'sleep'
  }
  if (isNapText(title)) return 'nap'
  if (isSleepText(title)) return 'sleep'
  if (kind === 'rest') {
    if (spanMinutes <= 180 && minuteOfDay >= 11 * 60 && minuteOfDay <= 16 * 60) return 'nap'
    return 'sleep'
  }
  return 'awake'
}

function isLifeVisible(source: string | undefined, visibility: 'companion-role' | undefined, sessionId?: string): boolean {
  if (sessionId === undefined) return true
  return source === sessionId || source === 'owner-ui' || source === 'builtin-default' || source === 'companion-role' || visibility === 'companion-role'
}

function pickPlanForDay(overview: LifeOverview, day: string, sessionId?: string): DayPlan | null {
  if (overview.today !== null && overview.today.date === day && overview.today.items.length > 0
    && isLifeVisible(overview.today.source, overview.today.visibility, sessionId)) return overview.today
  if (overview.tomorrow !== null && overview.tomorrow.date === day && overview.tomorrow.items.length > 0
    && isLifeVisible(overview.tomorrow.source, overview.tomorrow.visibility, sessionId)) return overview.tomorrow
  const historical = overview.history.find(item => item.date === day && item.items.length > 0
    && isLifeVisible(item.source, item.visibility, sessionId))
  return historical ?? null
}

const genericDailyFlavors: readonly string[] = [
  '步调轻缓一点',
  '顺手留个小记',
  '挑件小事专心做',
  '慢慢晃悠一会儿',
  '换个舒服的姿势',
]

function varyTitle(title: string, day: string, index: number): string {
  const trimmed = title.trim()
  const variants = routineFlavorVariants[trimmed]
  if (variants !== undefined && variants.length > 0) {
    const picked = variants[(dayHash(day) + index) % variants.length]
    return picked === undefined ? trimmed : `${trimmed}（${picked}）`
  }
  const flavor = genericDailyFlavors[(dayHash(day) + index) % genericDailyFlavors.length]
  return flavor === undefined || trimmed.length === 0 ? trimmed : `${trimmed} · ${flavor}`
}

function synthesizeRoutineTimeline(overview: LifeOverview, day: string, now: number, sessionId?: string): CompanionAmbientTimelineItem[] {
  const { schedule } = overview
  const useSchedule = isLifeVisible(schedule.source, schedule.visibility, sessionId)
  const entries: { startMin: number; endMin: number; title: string; location: string; kind: CompanionAmbientTimelineItem['kind'] }[] = []

  if (useSchedule) {
    for (const [idx, block] of schedule.blocks.entries()) {
      const startMin = Math.round(block.start * 60)
      const endMin = Math.round(block.end * 60)
      if (endMin <= startMin || startMin < 0 || endMin > 1440) continue
      const title = varyTitle(block.text, day, idx)
      const kind: CompanionAmbientTimelineItem['kind'] = isSleepText(block.text) || isNapText(block.text) ? 'rest' : 'routine'
      entries.push({ startMin, endMin, title, location: defaultLocation, kind })
    }

    // 根据作息睡眠起止补全夜间休息时段，确保 24h 时间轴连续。
    const wakeMin = Math.round(schedule.wakeHour * 60)
    const sleepMin = Math.round(schedule.sleepHour * 60)
    const sleepSpans: readonly [number, number][] = sleepMin === wakeMin
      ? []
      : sleepMin < wakeMin
        ? [[sleepMin, wakeMin]]
        : [[sleepMin, 1440], [0, wakeMin]]

    for (const [s, e] of sleepSpans) {
      if (e - s <= 0) continue
      const overlapped = entries.some(item => item.startMin < e && item.endMin > s)
      if (!overlapped) {
        entries.push({ startMin: s, endMin: e, title: '睡眠休息', location: defaultLocation, kind: 'rest' })
      }
    }
  }

  if (entries.length === 0) {
    const fallback = builtinDayPlan(day, now)
    return fallback.items.map((item, idx) => ({
      title: varyTitle(item.activity, day, idx),
      location: item.location || defaultLocation,
      start: item.start,
      end: item.end,
      kind: isSleepText(item.activity) || isNapText(item.activity) ? 'rest' : 'routine',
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

function buildDuePromises(overview: LifeOverview, day: string, endOfDayMs: number, sessionId?: string): CompanionAmbientPromiseItem[] {
  return overview.promises
    .filter(item => item.status === 'pending' && (item.dueAt === 0 || item.dueAt <= endOfDayMs)
      && (sessionId === undefined || item.source === 'owner-ui' || item.source === sessionId
        || item.conversation === sessionId || item.conversation === ''))
    .sort((a, b) => (a.dueAt === 0 ? Number.MAX_SAFE_INTEGER : a.dueAt)
      - (b.dueAt === 0 ? Number.MAX_SAFE_INTEGER : b.dueAt) || a.createdAt - b.createdAt)
    .slice(0, 2)
    .map(item => ({
      id: item.id,
      text: item.text.slice(0, 80),
      targetDate: item.dueAt > 0 ? localDay(item.dueAt) : day,
    }))
}

function clipSummary(value: string, maxChars = 190): string {
  const chars = Array.from(value.replace(/[\r\n\t]+/gu, ' ').trim())
  return chars.length <= maxChars ? chars.join('') : `${chars.slice(0, maxChars - 1).join('')}…`
}

/**
 * 纯只读推演搭子此刻的模拟日常状态、当前时间轴与临期约定。
 * 同时间段内保持输出稳定以维持模型提示前缀缓存；绝不推进物理时间或写入任何磁盘文件。
 * @param overview - 已读取的生活概览快照。
 * @param body - 同一时间点的模拟生理快照。
 * @param now - 可选计算时间（Unix 毫秒），默认当前系统时间。
 * @param sessionId - 可选根会话标识；传入时按会话可见性过滤计划、作息与约定。
 * @returns 有界且标明 `simulated: true` 的此刻日常视图。
 */
export function computeAmbientNow(overview: LifeOverview, body: BodyOverview, now = Date.now(), sessionId?: string): CompanionAmbientNow {
  const safeNow = Number.isFinite(now) ? now : Date.now()
  const date = new Date(safeNow)
  const day = localDay(safeNow)
  const minuteOfDay = date.getHours() * 60 + date.getMinutes()
  const plan = pickPlanForDay(overview, day, sessionId)

  const rawTimeline: CompanionAmbientTimelineItem[] = plan !== null
    ? plan.items.map(item => ({
      title: item.activity.slice(0, 60),
      location: item.location || defaultLocation,
      start: item.start,
      end: item.end,
      kind: isSleepText(item.activity) || isNapText(item.activity) ? 'rest' : 'plan',
      active: false,
    }))
    : synthesizeRoutineTimeline(overview, day, safeNow, sessionId)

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
  const activity = current?.title ?? (body.physical.sleeping ? '睡眠休息' : '自在待在小屋')
  const location = current?.location || defaultLocation
  const start = current?.start ?? `${pad2(date.getHours())}:00`
  const end = current?.end ?? hourToClock(date.getHours() + 1)
  const resting = current !== undefined
    ? classifyResting(current.title, current.kind, currentSpan, minuteOfDay, body)
    : (body.physical.sleeping ? (body.physical.sleepMode === 'nap' ? 'nap' : 'sleep') : 'awake')
  const duePromises = buildDuePromises(overview, day, dayEndMs(safeNow), sessionId)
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
