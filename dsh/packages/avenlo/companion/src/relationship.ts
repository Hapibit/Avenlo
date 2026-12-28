/** 零 Token 本地确定性关系成长阶段推演与共同里程碑计算。 */
import { readBodyInteractionCounts, type BodyOverview } from './body-state.ts'
import { builtinLifeSource, type DiaryEntry, type LifeOverview, type PromiseItem, type Review } from './life.ts'
import type {
  CompanionRelationshipChangedEvent,
  CompanionRelationshipMilestone,
  CompanionRelationshipStageId,
  CompanionRelationshipSummary,
} from './types.ts'
import { pickDefined } from './shared.ts'

/** 关系成长阶段计算所需的轻量生活计量摘要，避免全量深克隆日记与日计划历史。 */
export interface RelationshipLifeDigest {
  readonly authenticDiaryCount: number
  readonly firstDiary?: { readonly date: string; readonly createdAt: number }
  readonly earliestDiaryDayIndex?: number
  readonly promisesCount: number
  readonly promisesKeptCount: number
  readonly firstKeptPromiseAt?: number
  readonly earliestPromiseCreatedAt?: number
  readonly reviewsCount: number
}

/** 计算搭子关系成长摘要与里程碑所需的只读本地输入。 */
export interface RelationshipSummaryInput {
  readonly body: Pick<BodyOverview, 'config' | 'day'>
  readonly life: Pick<LifeOverview, 'diary' | 'promises' | 'reviews'> | RelationshipLifeDigest
  readonly now?: number
  /** 可选：跨会话长期记忆摘要条数，用于让高频深度协作的用户也能自然推进关系阶段。 */
  readonly sharedMemoryCount?: number
  /** 可选：跨面活跃互动天数（桌面/QQ/语音累计），让真实陪伴自然推进关系而无需手刷摸头。 */
  readonly activeInteractionDays?: number
  /** 可选：真实电脑端用户聊天累计轮次，让桌面日常交流稳步推进关系成长。 */
  readonly desktopChatTurns?: number
  /** 可选：跨面 QQ 主人私聊有效互动轮次。 */
  readonly qqInteractionCount?: number
  /** 可选：跨面实时语音有效通话/互动次数。 */
  readonly voiceInteractionCount?: number
}

interface StageSpec {
  readonly id: CompanionRelationshipStageId
  readonly label: string
  readonly minScore: number
  readonly toneHint: string
}

const DAY_MS = 86_400_000
const MAX_INTIMACY = 400

const DEFAULT_STAGE: StageSpec = {
  id: 'acquaintance',
  label: '初识相伴',
  minScore: 0,
  toneHint: '刚认识不久，说话自然真诚、用大白话直接帮上忙；不端架子也不讨好夸大，认真听完再回应',
}

const RELATIONSHIP_STAGES: readonly StageSpec[] = [
  DEFAULT_STAGE,
  {
    id: 'warming',
    label: '渐生默契',
    minScore: 20,
    toneHint: '渐渐熟起来，语气松弛自然、带点真诚关心；不靠客套敷衍，有判断直接用大白话说清',
  },
  {
    id: 'partner',
    label: '并肩搭子',
    minScore: 45,
    toneHint: '已是稳妥的并肩搭子，说话直爽坦诚、有事先给真话和依据；闲聊轻松接话，不迎合吹捧',
  },
  {
    id: 'tacit',
    label: '心照不宣',
    minScore: 70,
    toneHint: '已很熟稔，可以用亲切老搭子口吻偶尔打趣，记住共同经历；不顺着瞎捧，有问题照直说',
  },
  {
    id: 'soulmate',
    label: '灵魂老友',
    minScore: 90,
    toneHint: '深厚笃定的灵魂老友，零客套寒暄，松弛幽默又敢讲大实话，彼此默契托底',
  },
]

function refineToneHint(
  base: string,
  stageId: CompanionRelationshipStageId,
  companionDays: number,
  promisesKept: number,
): string {
  if (stageId === 'acquaintance') return base
  if (promisesKept >= 3) {
    return `${base}；已共同兑现 ${promisesKept} 次约定，更重实打实的靠谱落地`
  }
  if (companionDays >= 14) {
    return `${base}；已相伴 ${companionDays} 天，保持熟稔分寸与直白真诚`
  }
  return base
}

function clampBounded(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low
  return Math.max(low, Math.min(high, value))
}

function dayIndexFromTimestamp(timestamp: number): number | null {
  if (!Number.isFinite(timestamp) || timestamp < 0) return null
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return null
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS)
}

function dayIndexFromDateKey(dateKey: string): number | null {
  if (typeof dateKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(dateKey)) return null
  const year = Number(dateKey.slice(0, 4))
  const month = Number(dateKey.slice(5, 7))
  const day = Number(dateKey.slice(8, 10))
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const utc = new Date(0)
  utc.setUTCHours(0, 0, 0, 0)
  utc.setUTCFullYear(year, month - 1, day)
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null
  return Math.floor(utc.getTime() / DAY_MS)
}

function resolveTodayDayIndex(bodyDay: string, explicitNow: number | undefined): number {
  if (explicitNow !== undefined) {
    const fromNow = dayIndexFromTimestamp(explicitNow)
    if (fromNow !== null) return fromNow
  }
  const fromBodyDay = dayIndexFromDateKey(bodyDay)
  if (fromBodyDay !== null) return fromBodyDay
  return dayIndexFromTimestamp(Date.now()) ?? 0
}

function isRelationshipLifeDigest(
  life: Pick<LifeOverview, 'diary' | 'promises' | 'reviews'> | RelationshipLifeDigest,
): life is RelationshipLifeDigest {
  return 'authenticDiaryCount' in life
}

/**
 * 纯内存聚合关系成长所需的日记/约定/复盘只读计量摘要，不拷贝正文或历史日程。
 * @param life - 日记、约定与复盘只读列表或记录映射。
 * @returns 用于 {@link computeRelationshipSummary} 的紧凑计量摘要。
 */
export function summarizeRelationshipLife(life: {
  readonly diary: readonly DiaryEntry[]
  readonly promises: readonly PromiseItem[]
  readonly reviews: readonly Review[] | Readonly<Record<string, Review>>
}): RelationshipLifeDigest {
  let authenticDiaryCount = 0
  let firstDiary: { readonly date: string; readonly createdAt: number } | undefined
  let earliestDiaryDayIndex: number | undefined
  for (const entry of life.diary) {
    if (entry.source === builtinLifeSource || entry.text.trim().length === 0) continue
    authenticDiaryCount += 1
    if (
      firstDiary === undefined
      || entry.date.localeCompare(firstDiary.date) < 0
      || (entry.date === firstDiary.date && entry.createdAt < firstDiary.createdAt)
    ) {
      firstDiary = { date: entry.date, createdAt: entry.createdAt }
    }
    const dayIdx = dayIndexFromDateKey(entry.date)
      ?? (entry.createdAt > 0 ? dayIndexFromTimestamp(entry.createdAt) : null)
    if (dayIdx !== null && (earliestDiaryDayIndex === undefined || dayIdx < earliestDiaryDayIndex)) {
      earliestDiaryDayIndex = dayIdx
    }
  }

  let promisesKeptCount = 0
  let firstKeptPromiseAt: number | undefined
  let earliestPromiseCreatedAt: number | undefined
  for (const item of life.promises) {
    const createdAt = positiveTimestamp(item.createdAt)
    if (createdAt !== undefined && (earliestPromiseCreatedAt === undefined || createdAt < earliestPromiseCreatedAt)) {
      earliestPromiseCreatedAt = createdAt
    }
    if (item.status === 'done') {
      promisesKeptCount += 1
      const at = positiveTimestamp(item.doneAt > 0 ? item.doneAt : item.createdAt)
      if (at !== undefined && (firstKeptPromiseAt === undefined || at < firstKeptPromiseAt)) {
        firstKeptPromiseAt = at
      }
    }
  }

  const reviewsCount = Array.isArray(life.reviews)
    ? life.reviews.length
    : Object.keys(life.reviews).length

  return {
    authenticDiaryCount, promisesCount: life.promises.length, promisesKeptCount, reviewsCount,
    ...pickDefined({ firstDiary, earliestDiaryDayIndex, firstKeptPromiseAt, earliestPromiseCreatedAt }),
  }
}

function resolveCompanionDaysFromDigest(
  firstMetAt: number,
  earliestDiaryDayIndex: number | undefined,
  todayIndex: number,
): number {
  let earliest = earliestDiaryDayIndex
  if (firstMetAt > 0) {
    const metIndex = dayIndexFromTimestamp(firstMetAt)
    if (metIndex !== null && (earliest === undefined || metIndex < earliest)) {
      earliest = metIndex
    }
  }
  if (earliest === undefined) return 1
  return Math.max(1, todayIndex - earliest + 1)
}

function positiveTimestamp(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function earliestTimestamp(values: readonly (number | undefined)[]): number | undefined {
  let min: number | undefined
  for (const value of values) {
    const valid = positiveTimestamp(value)
    if (valid !== undefined && (min === undefined || valid < min)) {
      min = valid
    }
  }
  return min
}

function buildMilestone(
  id: string,
  title: string,
  detail: string,
  achieved: boolean,
  achievedAt?: number,
): CompanionRelationshipMilestone {
  const validAt = achieved ? positiveTimestamp(achievedAt) : undefined
  return { id, title, detail, achieved, ...pickDefined({ achievedAt: validAt }) }
}

/**
 * 纯本地零 Token 推演搭子 5 阶段关系成长摘要、进度与共同里程碑清单。
 * @param input - 当前模拟身体快照、生活概览与可选取样时间戳。
 * @returns 有界的关系阶段、语气提示、分值进度及共同里程碑列表。
 */
export function computeRelationshipSummary(input: RelationshipSummaryInput): CompanionRelationshipSummary {
  const counts = readBodyInteractionCounts(input.body.config)
  const intimacy = clampBounded(input.body.config.intimacy, 0, MAX_INTIMACY)
  const digest = isRelationshipLifeDigest(input.life) ? input.life : summarizeRelationshipLife(input.life)
  const diaryCount = digest.authenticDiaryCount
  const promisesKept = digest.promisesKeptCount
  const gentleCount = counts.petCount + counts.sootheCount + counts.treatCount

  const todayIndex = resolveTodayDayIndex(input.body.day, input.now)
  const companionDays = resolveCompanionDaysFromDigest(counts.firstMetAt, digest.earliestDiaryDayIndex, todayIndex)
  const elapsedDays = Math.max(0, companionDays - 1)

  const nonNegInt = (value: number | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
  const sharedMemoryCount = nonNegInt(input.sharedMemoryCount)
  const activeInteractionDays = nonNegInt(input.activeInteractionDays)
  const desktopChatTurns = nonNegInt(input.desktopChatTurns)
  const qqInteractionCount = nonNegInt(input.qqInteractionCount)
  const voiceInteractionCount = nonNegInt(input.voiceInteractionCount)
  const intimacyPoints = (intimacy / MAX_INTIMACY) * 25
  const daysPoints = Math.min(18, elapsedDays * (18 / 30))
  const diaryPoints = Math.min(12, diaryCount * 1.5)
  const promisePoints = Math.min(18, promisesKept * 4)
  const gentlePoints = Math.min(8, gentleCount * 0.5)
  const memoryPoints = Math.min(15, sharedMemoryCount * 0.8)
  const crossSurfaceWarmthPoints = Math.min(
    30,
    activeInteractionDays * 1.5
      + desktopChatTurns * 0.5
      + qqInteractionCount * 0.5
      + voiceInteractionCount * 1.5,
  )

  const score = clampBounded(
    Math.round(
      intimacyPoints + daysPoints + diaryPoints + promisePoints + gentlePoints + memoryPoints + crossSurfaceWarmthPoints,
    ),
    0,
    100,
  )

  let stageIndex = 0
  for (let idx = RELATIONSHIP_STAGES.length - 1; idx >= 0; idx--) {
    const candidate = RELATIONSHIP_STAGES[idx]
    if (candidate !== undefined && score >= candidate.minScore) {
      stageIndex = idx
      break
    }
  }
  const stage = RELATIONSHIP_STAGES[stageIndex] ?? DEFAULT_STAGE
  const nextStage = RELATIONSHIP_STAGES[stageIndex + 1]
  const progressPercent = nextStage === undefined
    ? 100
    : clampBounded(
      Math.round(((score - stage.minScore) / Math.max(1, nextStage.minScore - stage.minScore)) * 100),
      0,
      100,
    )

  const firstDiary = digest.firstDiary
  const firstPromiseAt = digest.firstKeptPromiseAt
  const firstActivityAt = earliestTimestamp([
    counts.firstMetAt,
    firstDiary?.createdAt,
    digest.earliestPromiseCreatedAt,
  ])
  const hasSharedFootprint = intimacy > 0
    || gentleCount > 0
    || counts.tailSlapCount > 0
    || diaryCount > 0
    || digest.promisesCount > 0
    || digest.reviewsCount > 0
    || companionDays >= 2
    || sharedMemoryCount > 0
    || activeInteractionDays > 0
    || desktopChatTurns > 0
    || qqInteractionCount > 0
    || voiceInteractionCount > 0

  const sootheAchieved = counts.sootheCount >= 1
  const sootheDetail = sootheAchieved
    ? counts.tailSlapCount >= 1
      ? `经历过 ${counts.tailSlapCount} 次甩尾小脾气又被温柔顺毛哄好（累计安抚 ${counts.sootheCount} 次）。`
      : `已温柔顺毛安抚 ${counts.sootheCount} 次，小情绪也能很快消解。`
    : '在搭子闹脾气或疲惫时摸头安抚一次即可解锁。'

  const milestones: CompanionRelationshipMilestone[] = [
    buildMilestone(
      'first-meeting',
      '初次相遇',
      hasSharedFootprint
        ? `已在桌面小屋相伴第 ${companionDays} 天，留下了最初的相处印记。`
        : '刚刚搬进桌面小屋，等待第一次互动或记录开启共同回忆。',
      hasSharedFootprint,
      firstActivityAt,
    ),
    buildMilestone(
      'first-diary',
      '首次记录日常日记',
      firstDiary !== undefined
        ? `已积累 ${diaryCount} 篇日常日记（首篇记录于 ${firstDiary.date}）。`
        : '尚未写下第一篇日常日记，完成一次晚间日记或随手记录即可解锁。',
      firstDiary !== undefined,
      firstDiary?.createdAt,
    ),
    buildMilestone(
      'first-promise-kept',
      '并肩兑现第一个约定',
      promisesKept >= 1
        ? `已一起兑现 ${promisesKept} 个共同约定，说到做到。`
        : '立下并共同完成第一个约定后解锁。',
      promisesKept >= 1,
      firstPromiseAt,
    ),
    buildMilestone(
      'soothe-reconcile',
      '摸头哄消气达成和解',
      sootheDetail,
      sootheAchieved,
    ),
    buildMilestone(
      'partner-bond',
      '默契老搭子',
      score >= 45
        ? `关系成长分达到 ${score}，已养成默契稳妥的并肩搭子节奏。`
        : `关系成长分达到 45 解锁（当前 ${score}/45）。`,
      score >= 45,
    ),
    buildMilestone(
      'soulmate-bond',
      '灵魂老友',
      score >= 90
        ? `跨越 ${companionDays} 天相伴与 ${promisesKept} 次守约，成为心照不宣的灵魂老友。`
        : `关系成长分达到 90 解锁（当前 ${score}/90）。`,
      score >= 90,
    ),
  ]

  return {
    stageId: stage.id, stageLabel: stage.label,
    toneHint: refineToneHint(stage.toneHint, stage.id, companionDays, promisesKept),
    score, progressPercent, ...pickDefined({ nextStageLabel: nextStage?.label }),
    companionDays, promisesKept, milestones,
  }
}

/** 返回关系阶段标识对应的 0-based 阶梯索引（`acquaintance=0 .. soulmate=4`）。 */
export function relationshipStageIndex(stageId: CompanionRelationshipStageId): number {
  const index = RELATIONSHIP_STAGES.findIndex(stage => stage.id === stageId)
  return index >= 0 ? index : 0
}

/** 从关系成长摘要构造规范的 `'avenlo/companion-relationship-changed'` 事件载荷。 */
export function buildRelationshipChangedEvent(
  summary: CompanionRelationshipSummary,
): CompanionRelationshipChangedEvent {
  return {
    stageId: summary.stageId,
    stageIndex: relationshipStageIndex(summary.stageId),
    stageLabel: summary.stageLabel,
    score: summary.score,
    companionDays: summary.companionDays,
    unlockedMilestoneIds: summary.milestones.filter(item => item.achieved).map(item => item.id),
  }
}

/** 在内存中追踪关系阶段与已解锁里程碑水位线，避免重复广播相同快照。 */
export interface RelationshipProgressNotifier {
  hasListener(): boolean
  readSharedMemoryCount(now: number): number | undefined
  setListener(
    listener: ((event: CompanionRelationshipChangedEvent) => void) | undefined,
    initialSummary?: CompanionRelationshipSummary,
    readSharedMemoryCount?: (now: number) => number,
  ): void
  checkAndEmit(summary: CompanionRelationshipSummary): CompanionRelationshipChangedEvent | undefined
}

/** 创建带去重水位线的关系演进事件派发器（冷启动仅建基线，不触发虚假广播）。 */
export function createRelationshipProgressNotifier(): RelationshipProgressNotifier {
  let listener: ((event: CompanionRelationshipChangedEvent) => void) | undefined
  let sharedMemoryReader: ((now: number) => number) | undefined
  let initialized = false
  let lastStageIndex = 0
  let lastUnlockedCount = 0
  let lastUnlockedIds = new Set<string>()

  const seedFrom = (summary: CompanionRelationshipSummary): void => {
    const baseline = buildRelationshipChangedEvent(summary)
    initialized = true
    lastStageIndex = baseline.stageIndex
    lastUnlockedCount = baseline.unlockedMilestoneIds.length
    lastUnlockedIds = new Set(baseline.unlockedMilestoneIds)
  }

  return {
    hasListener: () => listener !== undefined,
    readSharedMemoryCount: (now: number) => sharedMemoryReader?.(now),
    setListener(nextListener, initialSummary, nextReader) {
      listener = nextListener
      sharedMemoryReader = nextListener === undefined ? undefined : nextReader
      if (nextListener !== undefined && initialSummary !== undefined) {
        seedFrom(initialSummary)
      }
    },
    checkAndEmit(summary: CompanionRelationshipSummary): CompanionRelationshipChangedEvent | undefined {
      const event = buildRelationshipChangedEvent(summary)
      if (!initialized) {
        seedFrom(summary)
        return undefined
      }
      const stageAdvanced = event.stageIndex > lastStageIndex
      const milestoneUnlocked = event.unlockedMilestoneIds.length > lastUnlockedCount
        || event.unlockedMilestoneIds.some(id => !lastUnlockedIds.has(id))
      if (!stageAdvanced && !milestoneUnlocked) return undefined
      lastStageIndex = Math.max(lastStageIndex, event.stageIndex)
      for (const id of event.unlockedMilestoneIds) lastUnlockedIds.add(id)
      lastUnlockedCount = Math.max(lastUnlockedCount, lastUnlockedIds.size)
      if (listener !== undefined) {
        try {
          listener(event)
        } catch (err: unknown) {
          console.warn('companion: relationship-changed listener failed', err)
        }
      }
      return event
    },
  }
}
