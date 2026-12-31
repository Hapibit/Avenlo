/** 唯一产品人设与短时模拟状态；不包含长期记忆。 */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
export type { LifeSettings, DiaryEntry, Review, LifeHistoryTarget, PromiseItem, HomeSchedule, DayPlanItem, DayPlan, LifeCommand, LifeOverview } from './life.ts'
export type { HomeBodyConfig, BodyUpdate, BodyAction, VitalsCareBodyAction, BodyMetric, BodyOverview } from './body-state.ts'
export type { PersonaTreeNode, PersonaTreeView, PersonaTreeQueryResult } from './persona-tree.ts'

/** 跨桌宠与搭子页面共享的规范个人待办记录。 */
export interface PersonalTodoRecord {
  readonly id: string
  readonly text: string
  readonly dueAt: number | null
  readonly done: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** 个人待办局部更新载荷。 */
export interface PersonalTodoPatch {
  readonly text?: string
  readonly dueAt?: number | null
  readonly done?: boolean
}

/** 个人待办新建载荷。 */
export interface PersonalTodoCreateInput {
  readonly text: string
  readonly dueAt?: number | null
}
export type {
  TokenUsageCostEstimate,
  TokenUsageDayDetail,
  TokenUsageHeatmapCell,
  TokenUsageModelRow,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
  TokenUsageRangeDays,
  TokenUsageRecordInput,
  TokenUsageSource,
  TokenUsageSourceFilter,
  TokenUsageSourceRow,
  TokenUsageStreaks,
  TokenUsageTotals,
} from './token-usage-types.ts'
export {
  TOKEN_USAGE_PRICING_VERSION,
  TOKEN_USAGE_SOURCES,
  TOKEN_USAGE_USD_TO_CNY,
} from './token-usage-types.ts'
/** 单次身体互动动作前后的模拟心情与指标变化摘要（仅含本次动作响应，不新增持久化字段）。 */
export interface BodyActionOutcome {
  readonly action: import('./body-state.ts').BodyAction
  readonly moodLabelBefore: string
  readonly moodLabelAfter: string
  readonly deltas: readonly {
    readonly key: string
    readonly label: string
    readonly delta: number
    readonly before?: number
    readonly after?: number
  }[]
  readonly intimacyDelta: number
  readonly saturated: boolean
  readonly reactionLine: string
}
/** 用户生成动作始终进入原主会话，不创建另一个模型。 */
export type CompanionGenerationKind = 'diary' | 'daily' | 'weekly' | 'monthly' | 'dayplan' | 'tomorrow' | 'schedule'
/** 现有Store组合出的用户生活页快照。 */
export interface CompanionLifestyleView { life: import('./life.ts').LifeOverview; body: import('./body-state.ts').BodyOverview }

/** 模拟成长条目的稳定身份。 */
export type GrowthId = Branded<'AvenloGrowthId'>
/** PersonaTree 三层成长树层级：底层原始证据、中层行为/情绪模式、顶层稳定特质。 */
export type GrowthNodeLayer = 'evidence' | 'pattern' | 'trait'
/** DualMem 双流分类：常规角色成长特征或人设条件化主观洞察流。 */
export type GrowthStreamKind = 'trait' | 'subjective_insight'
/** 绑定客观记忆后的溯源状态（正常、源记忆已变动待复核、或源记忆遗忘后自动降权）。 */
export type GrowthEvidenceStatus = 'grounded' | 'needs_review' | 'demoted'
/** 用户偏好的搭子称呼适用场景（缺省或 `'default'` 表示日常通用）。 */
export type UserAddressScene = 'default' | 'casual' | 'focus' | 'late_night' | 'hype'
/** 用户自定义的单条搭子称呼偏好条目。 */
export type UserAddressEntry = {
  readonly name: string
  readonly scene?: UserAddressScene
}
/** 只影响表达的人设风格设置。 */
export type CompanionStyle = {
  length: 'short' | 'normal' | 'long'
  sass: number
  playfulness: number
  proactivity: number
  cute: number
  action: number
  swearLevel: 'off' | 'light' | 'mid' | 'custom'
  swearWords: string[]
  filler: boolean
  selfMock: boolean
  custom: string
  /** 可选的用户自定义称呼池（1–8 条，默认省略/空集按需开启，不预置土味称呼）。 */
  userAddresses?: UserAddressEntry[]
}
/** 可查看、更正、撤销的模拟附录（支持 DualMem 主观洞察流与 PersonaTree 三层溯源树），不是事实记忆。 */
export type GrowthTrait = {
  id: GrowthId
  text: string
  source: string
  weight: number
  pinned: boolean
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** 可选 PersonaTree 层级（缺省兼容视为 `'trait'`）。 */
  layer?: GrowthNodeLayer
  /** 可选 DualMem 流分类（缺省兼容视为 `'trait'`）。 */
  stream?: GrowthStreamKind
  /** 可选上层父节点 ID，构成 `evidence -> pattern -> trait` 有向溯源树。 */
  parentId?: GrowthId
  /** 可选关联的客观记忆 ID 列表（指向 `avenlo-memory`，不复制事实真源，源变更时自动降权/标待复核）。 */
  evidenceMemoryIds?: string[]
  /** 可选溯源健康状态（`grounded` / `needs_review` / `demoted`）。 */
  evidenceStatus?: GrowthEvidenceStatus
  /** 可选已失效或已变更的客观记忆 ID 列表，供用户或模型定位失效原因。 */
  invalidatedEvidenceIds?: string[]
}
/** 唯一基础人设及用户控制的模拟成长与静默开关。 */
export type PersonaRecord = {
  name: string
  description: string
  style: CompanionStyle
  silent: boolean
  growthEnabled: boolean
  growth: GrowthTrait[]
  /** 是否开启跨端对话轮数自动成长演化（默认 `true`）。 */
  readonly growthAutoEvolveEnabled?: boolean
  /** 跨端自动成长演化触发轮数阈值（默认 `30`，整数夹紧 `10..500`）。 */
  readonly growthAutoEvolveEvery?: number
  /** 距离上次成长演化以来已累计的跨端有效对话轮数（默认 `0`）。 */
  readonly growthTurnsSinceLastEvolve?: number
  /** 最近一次成长演化完成的毫秒时间戳（未演化时为 `undefined`）。 */
  readonly growthLastEvolvedAt?: number
  /** 最近一次成长演化结果的可读摘要（如演化条数或无新变化说明）。 */
  readonly growthLastEvolveSummary?: string
}
/** 基础设定的部分变更，须经用户确认。 */
export type PersonaUpdate = { name?: string; description?: string; style?: Partial<CompanionStyle> }
/** 独立保存的基础人设快照；不含成长、心情或生理。 */
export type PersonaBaseline = Pick<PersonaRecord, 'name' | 'description' | 'style'>
/** 成长回合可参考的会话范围：当前主会话或全部 live 主会话。 */
export type GrowthEvolutionScope = 'current' | 'all'

/** Source-backed identities for one finished growth turn. */
export interface GrowthEvolutionReceipt {
  requestId: string
  sessionId: SessionId
  turn: number
  entries: { id: GrowthId; sourceSeq: number; revision: number }[]
}

/** The outcome for a root included in an explicit all-session request. */
export type GrowthRootOutcome =
  | { status: 'completed' | 'interrupted'; receipt: GrowthEvolutionReceipt }
  | { status: 'failed' | 'skipped'; sessionId: SessionId }

/** Growth items that survived the store's retention policy. */
export interface GrowthEvolutionResult {
  added: number
  traits: string[]
  scope: GrowthEvolutionScope
  notRetained?: number
  receipt?: GrowthEvolutionReceipt
  interrupted?: true
  roots?: GrowthRootOutcome[]
  skippedRoots?: number
}
/** 主回合内的模拟成长候选及真实来源说明。 */
export type GrowthInput = {
  text: string
  source: string
  weight?: number
  pinned?: boolean
  enabled?: boolean
  layer?: GrowthNodeLayer
  stream?: GrowthStreamKind
  parentId?: GrowthId
  evidenceMemoryIds?: readonly string[]
}
/** 现有模拟条目的部分更正。 */
export type GrowthUpdate = {
  text?: string
  source?: string
  weight?: number
  pinned?: boolean
  enabled?: boolean
  layer?: GrowthNodeLayer
  stream?: GrowthStreamKind
  parentId?: GrowthId | null
  evidenceMemoryIds?: readonly string[]
  evidenceStatus?: GrowthEvidenceStatus
}
/** 模拟表达数值维度，不表示用户情绪。 */
export type MoodDimension = 'energy' | 'warmth' | 'calm'
/** 持久全局心情事件值及真实来源；回落读取不推进时间。 */
export type MoodState = {
  label: string
  current: Record<MoodDimension, number>
  updatedAt: number
  reason: string
  lastSource: { sessionId: SessionId; eventNo: number } | null
}
/** 模型明确下达的模拟心情变化。 */
export type MoodChange = { label?: string; deltas?: Partial<Record<MoodDimension, number>>; reason: string }
/** 搭子自己的模拟生理维度，与MoodDimension及用户健康独立。 */
export type VitalsDimension = 'hunger' | 'thirst' | 'sleepiness'
/** 逻辑模型明确下达的模拟生理事件，不检测用户词语。 */
export type VitalsEvent = 'ate' | 'drank' | 'slept' | 'stayed_up'
/** 显式生理事件及有界附加变化；Store统一填写真实来源和事件时间。 */
export type VitalsChange = { event: VitalsEvent; delta?: Partial<Record<VitalsDimension, number>> }
/** 持久事件后的模拟生理值；只读结算不推进时间或来源。 */
export type VitalsState = { current: Record<VitalsDimension, number>; updatedAt: number; lastSource: MoodState['lastSource'] }
/** 已结算的有界模拟描述，不产生任务执行限制。 */
export type VitalsSnapshot = VitalsState & { label: string; hints: string[]; simulated: true }
/** 根会话独立的短时表达标签和约束。 */
export type SessionPosture = { label: string; constraints?: string[] }
/** 交给官方状态平面的有界搭子当前值。 */
export type CompanionSnapshot = {
  persona: { name: string; description: string; style: CompanionStyle }
  silent: boolean
  proactivity: number
  growthEnabled: boolean
  growthPolicy: string
  growth: GrowthTrait[]
  moodEnabled?: boolean
  mood: MoodState & { simulated: true }
  /** 兼容旧wire消费者而可选；本Store生成的每份快照始终含vitals。 */
  vitals?: VitalsSnapshot
  posture?: SessionPosture
}
/** 可同步到 Companion 模拟状态的显式桌宠动作。 */
export type CompanionPetAction = 'sleep' | 'wake' | 'feed' | 'petting'
/** 搭子相处氛围 4 档瞬态预设。 */
export type CompanionVibePreset = 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'
/** 含轻互动与瞬态桌面情绪回流在内的扩展桌宠动作。 */
export type CompanionExtendedPetAction = CompanionPetAction | 'drink' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'
/** 纯内存 10 分钟衰减的桌宠瞬态情绪互动余韵。 */
export interface CompanionRecentPetMoment {
  readonly kind: CompanionExtendedPetAction
  readonly at: number
  readonly expiresAt: number
  readonly summary: string
}
/** 交互式探索/学习微件传回的会话级瞬态学习信号分类。 */
export type CompanionLearningReactionKind = 'explored' | 'aha' | 'confused'
/** 搭子在讲解与问题拆解时优先采用的用户教学风格偏好。 */
export type CompanionTeachingStyle = 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'
/** 伴学脚手架互动模式：关闭 / 温柔脚手架（默认）/ 严格苏格拉底（与 `@deepseek-ai/dsh-avenlo-contracts` 严格同构）。 */
export type StudyPedagogyMode = 'off' | 'gentle-scaffold' | 'strict-socratic'
/** 学习概念或错因条目的精准原文/知识图谱溯源锚点（与 `@deepseek-ai/dsh-avenlo-contracts` 严格同构）。 */
export interface StudySourceRef {
  readonly libraryId?: string
  readonly path?: string
  readonly title?: string
  readonly page?: number
  readonly startLine?: number
  readonly expectedSha256?: string
  readonly graphFilePath?: string
  readonly nodeId?: string
}
/** 交互式讲解微件回传的可选学习溯源锚点输入（支持工作区图路径、来源文档或结构化 `StudySourceRef`）。 */
export interface CompanionLearningAnchorInput {
  readonly graphFilePath?: string
  readonly sourceDoc?: string | { readonly path: string; readonly page?: number }
  readonly sourceRef?: StudySourceRef
}
/** 语音通话挂断沉淀的口头约定输入。 */
export interface CompanionVoiceCommitmentInput {
  readonly sessionId: string
  readonly text: string
  readonly callId?: string
  readonly at?: number
  readonly utteranceStartedAt?: number
  readonly callStartedAt?: number
  readonly source?: string
}
/** 电脑桌面主对话或桌宠自由聊自动捕获主人/搭子承诺的输入。 */
export interface CompanionOwnerChatPromiseInput {
  readonly sessionId: string
  readonly text: string
  readonly messageId?: string
  readonly at?: number
  readonly source?: string
  readonly role?: 'owner' | 'assistant'
}

/** 搭子主页展示的近期共学亮点印记（持久化保存于 companion_kv，独立于基础人设与事实记忆库）。 */
export interface CompanionLearningHighlight {
  readonly topic: string
  readonly title?: string
  readonly kind: CompanionLearningReactionKind
  readonly at: number
  readonly sessionId?: string
  readonly graphFilePath?: string
  readonly sourceDoc?: { readonly path: string; readonly page?: number }
  readonly sourceRef?: StudySourceRef
}
/** 纯内存按根会话隔离的学习探索反馈信号（20 分钟过期，不写入持久人设或记忆库）。 */
export interface CompanionLearningSignal {
  readonly kind: CompanionLearningReactionKind
  readonly topic: string
  readonly title?: string
  readonly detail?: string
  readonly graphFilePath?: string
  readonly sourceDoc?: { readonly path: string; readonly page?: number }
  readonly sourceRef?: StudySourceRef
  readonly at: number
  readonly expiresAt: number
}
/** 0-Token 关系演进 5 阶段标识。 */
export type CompanionRelationshipStageId = 'acquaintance' | 'warming' | 'partner' | 'tacit' | 'soulmate'
/** 搭子关系演进共同里程碑条目。 */
export interface CompanionRelationshipMilestone {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly achieved: boolean
  readonly achievedAt?: number
}
/** 搭子关系成长摘要与里程碑清单。 */
export interface CompanionRelationshipSummary {
  readonly stageId: CompanionRelationshipStageId
  readonly stageLabel: string
  readonly toneHint: string
  readonly score: number
  readonly progressPercent: number
  readonly nextStageLabel?: string
  readonly companionDays: number
  readonly promisesKept: number
  readonly milestones: readonly CompanionRelationshipMilestone[]
}
/** 搭子关系阶段进阶或解锁新共同里程碑时向 Cordis 总线广播的只读事件载荷。 */
export interface CompanionRelationshipChangedEvent {
  readonly stageId: CompanionRelationshipStageId
  readonly stageIndex: number
  readonly stageLabel: string
  readonly score: number
  readonly companionDays: number
  readonly unlockedMilestoneIds: readonly string[]
}
/** 搭子后台生活调度器可读状态与跳过原因分类。 */
export type CompanionLifeSchedulerReason =
  | 'disabled'
  | 'startup_grace'
  | 'silent_mode'
  | 'dnd'
  | 'l0_focus'
  | 'budget_exhausted'
  | 'model_error'
  | 'no_idle_session'
  | 'already_ran_today'
  | 'completed'

/** 搭子后台生活自主调度器只读运行遥测状态。 */
export interface CompanionLifeSchedulerStatus {
  readonly autoEnabled: boolean
  readonly lastRunAt: number | null
  readonly lastDiaryDate: string | null
  readonly lastDreamDate: string | null
  readonly lastSkipReason: CompanionLifeSchedulerReason | null
  readonly lastError: string | null
  readonly nextWakeupAt: number | null
}

/** 首屏英雄卡片展示的最新一篇角色日记摘要。 */
export interface CompanionHeroLatestDiary {
  readonly id: string
  readonly date: string
  readonly moodLabel: string
  readonly snippet: string
  readonly createdAt: number
}

/** 面向用户界面的近 7 天本地脱敏桌面节律只读摘要（零窗口标题/URL/进程名）。 */
export interface CompanionUserRhythmSummary {
  readonly hasSummary: boolean
  readonly recordedDays: number
  readonly sampleDays: number
  readonly totalBuckets: number
  readonly activeStartHour: number | null
  readonly activeEndHour: number | null
  readonly peakFocusHours: readonly number[]
  readonly peakRelaxHours: readonly number[]
  readonly pacingHint: string | null
}

/** 搭子生命仪表盘首屏只读整合快照。 */
export interface CompanionLifeHeroSnapshot {
  readonly name: string
  readonly silent: boolean
  readonly moodLabel: string
  readonly vitals: { readonly hunger: number; readonly thirst: number; readonly sleepiness: number; readonly label: string }
  readonly ambientNow: CompanionAmbientNow
  readonly recentPetMoment?: CompanionRecentPetMoment
  readonly relationship: CompanionRelationshipSummary
  readonly autoScheduleEnabled: boolean
  readonly diaryHour: number
  readonly vibePreset: CompanionVibePreset
  readonly teachingStyle: CompanionTeachingStyle
  readonly studyMode: StudyPedagogyMode
  readonly recentLearningHighlights?: readonly CompanionLearningHighlight[]
  readonly latestDiary?: CompanionHeroLatestDiary
  readonly diaryCount: number
  readonly lifeSchedulerStatus?: CompanionLifeSchedulerStatus
  readonly bodyEnabled?: boolean
  readonly moodEnabled?: boolean
}
/** 搭子快层 24h 时间轴单条实时推演条目。 */
export interface CompanionAmbientTimelineItem {
  title: string
  location?: string
  start: string
  end: string
  kind: 'plan' | 'routine' | 'rest'
  active: boolean
}
/** 搭子快层近期临期约定摘要。 */
export interface CompanionAmbientPromiseItem {
  id: string
  text: string
  targetDate?: string
  dueAt?: number
}
/** 搭子零 Token 快层此刻模拟日常只读快照。 */
export interface CompanionAmbientNow {
  simulated: true
  activity: string
  location: string
  start: string
  end: string
  resting: 'awake' | 'nap' | 'sleep'
  duePromises: readonly CompanionAmbientPromiseItem[]
  timeline: readonly CompanionAmbientTimelineItem[]
  summary: string
}

/** 供同进程表达入口读取搭子状态及同步已核验的显式桌宠动作。 */
export interface CompanionService {
  /**
   * 读取全局已结算搭子快照。
   * @returns 脱离内部引用的全局快照。
   */
  snapshot(): CompanionSnapshot
  /**
   * 读取附带指定根会话姿态的搭子快照。
   * @param sessionId - 目标根会话标识。
   * @returns 含对应会话姿态（若已附加）的搭子快照。
   */
  snapshotFor(sessionId: string): CompanionSnapshot
  /**
   * 读取当前全局静默免打扰状态。
   * @returns 开启免打扰时为 true，否则为 false。
   */
  silent(): boolean
  /**
   * 读取当前全局主动程度（0–100）。
   * @returns 0 至 100 的整数主动程度。
   */
  proactivity(): number
  /**
   * 纯只读推演搭子此刻的模拟日常状态与临期约定，不写盘或消耗模型 Token。
   * @param sessionId - 可选根会话标识，用于按会话可见性过滤约定与日常来源。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 有界且标明 `simulated: true` 的此刻日常视图。
   */
  ambientNow(sessionId?: string, now?: number): CompanionAmbientNow
  /**
   * 纯只读读取当前身体生理状态里的基础愤怒情绪值（`0..1`）；身体子存储不可用时返回 `undefined`。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns `0..1` 区间的基础生理愤怒值，或不可用时的 `undefined`。
   */
  anger?(now?: number): number | undefined
  /**
   * 纯只读读取当前已结算的模拟心情标签（关闭心情时返回空串）。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 当前有效心情标签；关闭模拟心情时为空串。
   */
  moodLabel?(now?: number): string
  /**
   * 纯只读读取搭子模拟身体与周期状态总览（不写盘）。
   * @param month - 目标日历月份 `YYYY-MM`。
   * @param day - 当前本地日期 `YYYY-MM-DD`。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 标明 `simulated: true` 的身体总览视图。
   */
  bodyOverview?(month: string, day: string, now?: number): import('./body-state.ts').BodyOverview
  /**
   * 纯只读读取搭子模拟生活概览（日记、复盘、约定、作息）。
   * @param day - 目标本地日历日 `YYYY-MM-DD`。
   * @returns 指定日的生活概览只读视图。
   */
  lifeOverview?(day: string): import('./life.ts').LifeOverview
  /**
   * 无需新建或污染对话消息，直接在后台静默生成日记、日程、复盘或作息并写入同一搭子存储。
   * @param kind - 目标产物类型。
   * @param date - 目标日期 `YYYY-MM-DD`。
   * @param signal - 取消信号。
   * @returns 提交后的生活命令结果。
   */
  generateLifeSilently?(
    kind: CompanionGenerationKind,
    date: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; command: import('./life.ts').LifeCommand }>
  /**
   * 按 4 档相处氛围预设调节运行期默认主动度与已附加根会话的瞬态表达姿态。
   * @param preset - 用户选择的相处氛围档位。
   * @param signal - 可选取消信号。
   */
  setVibePreset(preset: CompanionVibePreset, signal?: AbortSignal): Promise<void>
  /**
   * 将 Pet Host 已验权且收到成功回执的动作记录在同一个搭子存储中。
   * @param sessionId - 当前活动根会话的身份；未打开会话的本地抚摸或休息可传 `null`。
   * @param action - 收到成功回执的桌宠动作。
   * @param signal - 提交前的取消信号。
   * @returns 发生同步写入返回 true，关闭了模拟状态或指定了无效根会话时返回 false。
   */
  recordPetInteraction(sessionId: SessionId | null, action: CompanionPetAction, signal: AbortSignal): Promise<boolean>
  /**
   * 读取指定根会话尚未过期的纯内存学习探索反馈信号（用于跨入口同步教学现场）。
   * @param sessionId - 目标根会话标识。
   * @param now - 可选判定时间戳（Unix 毫秒）。
   * @returns 未过期的学习信号副本，或不存在/已过期时的 `undefined`。
   */
  learningSignalFor?(sessionId: string, now?: number): CompanionLearningSignal | undefined
  /**
   * 读取指定根会话尚未过期的有序学习探索微轨迹（最多 5 条）。
   * @param sessionId - 目标根会话标识。
   * @param now - 可选判定时间戳（Unix 毫秒）。
   * @returns 按时间升序排列的学习信号副本数组。
   */
  learningTrailFor?(sessionId: string, now?: number): readonly CompanionLearningSignal[]
  /**
   * 读取持久化的近期共学亮点（最多 16 条，按最近时间倒序排列）。
   * @returns 脱离内部引用的共学亮点副本数组。
   */
  learningHighlights?(): readonly CompanionLearningHighlight[]
  /** 读取当前全局教学偏好（`balanced` / `analogy-first` / `hands-on-lab` / `concise-direct`）。 */
  teachingStyle?(): CompanionTeachingStyle
  /** 设置并持久化用户的教学风格偏好。 */
  setTeachingStyle?(style: CompanionTeachingStyle, signal?: AbortSignal): Promise<void>
  /** 读取当前全局伴学互动模式（`'off'` / `'gentle-scaffold'` / `'strict-socratic'`，默认 `'gentle-scaffold'`）。 */
  studyMode?(): StudyPedagogyMode
  /** 设置并持久化用户的伴学互动模式。 */
  setStudyMode?(mode: StudyPedagogyMode, signal?: AbortSignal): Promise<void>
  /** 纯只读构建当前 PersonaTree 三层成长树与 DualMem 主观洞察视图。 */
  personaTree?(): import('./persona-tree.ts').PersonaTreeView
  /** 按当前话题查询条件化下钻 PersonaTree，返回相关特质/洞察及支撑证据链。 */
  queryPersonaTree?(query: string, maxNodes?: number): import('./persona-tree.ts').PersonaTreeQueryResult
  /**
   * 从主人对话原文提取明确承诺并幂等持久化至跨端承诺清单（遵循静默、主动度、`promiseEnabled` 与去重/墓碑门控）。
   * @param input - 对话会话标识、原文文本、可选消息标识、时间戳与来源标识（缺省为 `desktop_owner_chat`）。
   * @param signal - 可选取消信号。
   * @returns 提取命中且成功新增持久化承诺时返回 `true`，否则返回 `false`。
   */
  recordOwnerChatPromise?(input: CompanionOwnerChatPromiseInput, signal?: AbortSignal): Promise<boolean>
}
export type {
  AttentionEscalation,
  AttentionEscalationChangedEvent,
  EscalationSeverity,
} from './attention-arbiter-types.ts'
/** 只作用于本包完整结果的部署上限。 */
export type CompanionLimits = {
  /**
   * 包含 domain、scope 与 value 的完整状态平面快照 UTF-8 字节上限（512–16384）。
   */
  maxSnapshotBytes?: number
  /**
   * 模拟成长附录最多持久保留的完整条目数（1–30）。
   */
  maxGrowthEntries?: number
  /**
   * 单次向模型状态平面投影的已启用成长条目上限（1–12）。
   */
  maxVisibleGrowthEntries?: number
}
