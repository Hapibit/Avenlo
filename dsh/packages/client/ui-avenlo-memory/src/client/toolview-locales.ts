/** Localized ZH/EN copy and shared pure parsing/lifecycle helpers for Avenlo memory, companion, and QQ toolview cards. */
import { useCallback, useState } from 'react'
import {
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloToolStatus,
  type ToolTextContentBlock,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MemoryKey } from './locales.ts'

/** Supported UI locales for toolview cards without expanding `locales.ts`. */
export type ToolViewLocale = 'zh' | 'en'

/** Structural subset of `ui-chat`'s `UseDisclosure` hook accepted by Avenlo toolview cards. */
export type UseDisclosureLike = () => {
  readonly expanded: boolean
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

/** Structural subset of `PreparingToolCall | StartedToolCall | ToolResultNode` consumed by toolview cards. */
export interface ToolBlockLike {
  readonly args?: {
    readonly text?: (key: string) => string | undefined
    readonly value?: (key: string) => unknown
    readonly keys?: () => readonly string[]
  } | undefined
  readonly argsRaw?: string | undefined
  readonly call?: { readonly name?: string | undefined; readonly argsRaw?: string | undefined } | null | undefined
  readonly content?: readonly ToolTextContentBlock[] | undefined
  readonly isError?: boolean | undefined
  readonly error?: {
    readonly name?: string | undefined
    readonly code?: string | undefined
    readonly reason?: string | undefined
  } | undefined
}

/** Common props injected into `tool.call.toolview` cards registered by `ui-avenlo-memory`. */
export interface AvenloToolViewProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName: string
  readonly block: ToolBlockLike
  readonly t: (key: MemoryKey, params?: Record<string, string | number>) => string
  readonly useDisclosure?: UseDisclosureLike | undefined
  readonly inspect?: (() => void) | undefined
  readonly callId?: string | undefined
}

/** Chinese copy dictionary for all 22 memory, companion, and QQ toolview cards. */
export const toolviewZh = {
  inspectCall: '查看调用',
  statusPreparing: '准备中',
  statusRunning: '执行中',
  statusDone: '已完成',
  statusError: '失败',
  statusStopped: '已中断',
  statusCancelled: '已取消',
  statusDiscarded: '已忽略',
  statusBlocked: '已拦截',
  statusApplied: '已应用',
  statusDraft: '待确认草稿',
  statusActive: '已生效',
  statusQueued: '已入待审',
  statusSent: '已发送',
  statusEmpty: '无结果',
  errorDetailFallback: '工具执行失败，请展开详情或重试。',
  stoppedDetailFallback: '此次调用已中断，未完成写入。',
  memorySearchTitle: '检索长期记忆',
  memorySearchEmpty: '未找到相关记忆',
  memoryForgetSingle: '遗忘 1 条记忆',
  memoryForgetCount: '遗忘 {count} 条记忆',
  memoryForgetPreparing: '准备遗忘 {count} 条记忆',
  memoryForgetDetailCount: '本次共遗忘 {count} 条长期记忆及其关联历史。',
  memoryForgetCancelledDetail: '已取消遗忘请求，原有记忆均保留。',
  memoryDiscardedDetail: '内容被判定为低价值噪声，未写入长期记忆。',
  memoryCancelledDetail: '已取消写入，长期记忆未发生变更。',
  memoryContentLabel: '内容',
  memoryCategoryLabel: '分类',
  memoryDomainLabel: '领域',
  memoryScopeLabel: '范围',
  memoryTopicLabel: '主题',
  memoryReasonLabel: '说明',
  memoryIndexTitle: '记忆主题目录',
  memoryIndexSummary: '{active} 条记忆 · {buckets} 个主题',
  memoryIndexSummaryHealth: '{active} 条记忆 · {buckets} 个主题 · 健康度 {score}%',
  memoryIndexActiveLabel: '生效记忆',
  memoryIndexBucketsLabel: '主题桶',
  memoryIndexHealthLabel: '健康度',
  memoryIndexBucketMeta: '{domain} · {count} 条',
  memoryIndexEmpty: '当前记忆目录为空',
  memoryIndexMoreBuckets: '另有 {count} 个主题未展开。',
  healthGradeHealthy: '良好',
  healthGradeAttention: '建议留意',
  healthGradeRotRisk: '建议整理',
  memoryDraftTitle: '暂存记忆草稿',
  memoryDraftPending: '待确认草稿',
  memoryReviewTitle: '审核记忆草稿',
  memoryReviewSummary: '批准 {approved} · 拒绝 {rejected}',
  memoryReviewSummaryKept: '批准 {approved} · 拒绝 {rejected} · 保留 {kept}',
  memoryReviewPreparing: '待审核 {count} 条草稿',
  memoryReviewApprovedLabel: '已批准',
  memoryReviewRejectedLabel: '已拒绝',
  memoryReviewKeptLabel: '保留草稿',
  memoryReviewNoChange: '未更改草稿状态',
  recentNoteTitle: '记录近期要点',
  recentNoteSession: '仅本会话',
  recentNoteShared: '跨会话共享',
  studyReviewTitle: '学习间隔复习',
  studyReviewSummary: '评分：{rating}',
  studyReviewSummaryNext: '评分：{rating} · 下次复习 {next}',
  studyReviewRatingLabel: '回忆评分',
  studyReviewMasteryLabel: '掌握状态',
  studyReviewNextLabel: '下次复习',
  studyReviewStabilityLabel: '记忆稳定度',
  studyReviewRepsLabel: '累计复习',
  studyReviewPromoted: '已晋升已掌握',
  studyReviewDays: '{days} 天',
  studyReviewRepsValue: '{count} 次',
  ratingAgain: '重来',
  ratingHard: '困难',
  ratingGood: '良好',
  ratingEasy: '简单',
  masteryWeak: '待攻克',
  masteryReviewing: '待复测',
  masteryMastered: '已掌握',
  masteryResolved: '已解决',
  experienceListTitle: '查看可记录经历',
  experienceRememberTitle: '记录互动经历',
  experienceCandidatesCount: '{count} 条候选经历',
  experienceCandidatesEmpty: '暂无可记录经历',
  experienceAllowsShared: '可记为共同经历',
  experienceAssistantOnly: '助手执行经历',
  proposeTitle: '提交记忆提案',
  proposeEvidenceLabel: '参考依据',
  proposeEvidenceCount: '{count} 项证据',
  domainDaily: '日常',
  domainProject: '项目',
  domainStudy: '学习',
  categoryUserFact: '用户事实',
  categoryAiBackground: '助手设定',
  categorySharedExperience: '共同经历',
  scopeGlobal: '全局',
  scopeWorkspace: '当前工作区',
  scopeSession: '仅本会话',
  companionGetTitle: '读取搭子状态',
  companionGetPersonaLabel: '搭子名称',
  companionGetDescLabel: '基础设定',
  companionGetMoodLabel: '当前心情',
  companionGetVitalsLabel: '身体感受',
  companionGetPostureLabel: '互动姿态',
  companionGetGrowthLabel: '成长记录',
  companionGetGrowthCount: '{count} 条',
  companionGetSilentTag: '静默勿扰',
  companionGetPinnedTag: '置顶',
  companionGetDisabledTag: '已停用',
  companionProfileTitle: '更新搭子人设',
  companionProfileChangedLabel: '变更字段',
  companionProfileFieldName: '搭子名称',
  companionProfileFieldDesc: '基础设定',
  companionProfileFieldLength: '回复长度',
  companionProfileFieldSass: '调皮档位',
  companionProfileFieldPlayfulness: '调皮程度',
  companionProfileFieldProactivity: '主动程度',
  companionProfileFieldCute: '可爱表达',
  companionProfileFieldAction: '文字动作',
  companionProfileFieldSwear: '口语风格',
  companionProfileFieldFiller: '语气词',
  companionProfileFieldSelfMock: '自嘲表达',
  companionProfileFieldCustom: '自定义口吻',
  companionProfileFieldAddresses: '专属称呼',
  companionGrowthTitle: '更新搭子成长',
  companionGrowthActionLabel: '操作',
  companionGrowthLayerLabel: '层级',
  companionGrowthStreamLabel: '分类',
  companionGrowthTotalLabel: '当前成长总数',
  companionGrowthNotRetained: '未保留',
  companionGrowthIncognito: '无痕已跳过',
  growthActionAdd: '新增',
  growthActionEdit: '修改',
  growthActionRemove: '移除',
  growthLayerEvidence: '原始证据',
  growthLayerPattern: '行为模式',
  growthLayerTrait: '稳定特质',
  growthStreamTrait: '成长特征',
  growthStreamInsight: '主观洞察',
  companionMoodTitle: '更新搭子心情',
  companionMoodLabel: '心情',
  companionMoodDeltaLabel: '情绪变化',
  companionMoodStateLabel: '当前状态',
  moodDimEnergy: '活力',
  moodDimWarmth: '亲和',
  moodDimCalm: '平稳',
  companionVitalsTitle: '更新生理感受',
  companionVitalsEventLabel: '事件',
  companionVitalsStateLabel: '感受状态',
  companionVitalsMetricsLabel: '当前数值',
  companionVitalsHintsLabel: '提示',
  vitalsEventAte: '用餐',
  vitalsEventDrank: '喝水',
  vitalsEventSlept: '小憩/睡眠',
  vitalsEventStayedUp: '熬夜',
  vitalsSatiety: '饱腹度',
  vitalsHydration: '水分',
  vitalsEnergy: '精力',
  companionPostureTitle: '调整互动姿态',
  companionPostureLabel: '临时语气',
  companionPostureConstraints: '{count} 条约束',
  companionLifeReadTitle: '查看搭子生活',
  companionLifeWriteTitle: '更新搭子生活',
  companionLifeKindLabel: '类型',
  companionLifeDateLabel: '日期',
  companionLifeSummaryDiary: '日记 {count} 篇',
  companionLifeSummaryReview: '复盘 {count} 篇',
  companionLifeSummaryPromise: '约定 {count} 项',
  companionLifeSummaryPlan: '日程 {count} 项',
  companionLifeScheduleHours: '{wake}:00 起床 · {sleep}:00 入睡',
  companionLifeEmpty: '暂无生活记录',
  lifeKindDiary: '日记',
  lifeKindDiaryEdit: '编辑日记',
  lifeKindReview: '复盘',
  lifeKindPromise: '约定',
  lifeKindPromiseStatus: '约定状态',
  lifeKindPromiseRemove: '移除约定',
  lifeKindSchedule: '作息',
  lifeKindDayplan: '日程',
  promiseStatusDone: '已兑现',
  promiseStatusMissed: '未兑现',
  promiseStatusPending: '待兑现',
  companionBodyTitle: '模拟身体状态',
  companionBodyActionLabel: '操作',
  companionBodyPhaseLabel: '周期阶段',
  companionBodyPhysicalLabel: '体征概览',
  companionBodyHormonesLabel: '节律指标',
  companionBodySymptomsLabel: '状态提示',
  companionBodyDisabled: '模拟已关闭',
  bodyActionGet: '读取状态',
  bodyActionComfort: '安抚',
  bodyActionAnnoy: '惹怒',
  bodyActionCalm: '平复',
  bodyActionReroll: '刷新状态',
  companionTodoTitle: '个人待办',
  companionTodoListSummary: '共 {total} 项（{pending} 项待办）',
  companionTodoEmpty: '暂无待办',
  companionTodoAdded: '已添加',
  companionTodoUpdated: '已更新',
  companionTodoCompleted: '已完成',
  companionTodoRemoved: '已删除',
  companionTodoDueLabel: '截止',
  qqContactsTitle: '查询 QQ 联系人',
  qqContactsSummary: '{count} 位联系人',
  qqContactsEmpty: '未找到匹配联系人',
  qqContactsGatewayLabel: '网关状态',
  qqContactsCountLabel: '匹配数量',
  qqContactsQueryLabel: '筛选词',
  qqContactsMore: '另有 {count} 位联系人未展开。',
  qqSendTitle: '发送 QQ 消息',
  qqSendRecipientLabel: '发送对象',
  qqSendMessageLabel: '消息内容',
  qqSendTimeLabel: '发送时间',
  qqTypePrivate: 'QQ 好友',
  qqTypeGroup: 'QQ 群',
  qqTypeAll: '全部',
  qqGatewayConnected: '已连接',
  qqGatewayConnecting: '连接中',
  qqGatewayDisconnected: '未连接',
  qqGatewayError: '异常',
} as const

/** Strictly typed locale key union for all toolview strings. */
export type ToolViewLocaleKey = keyof typeof toolviewZh

/** English copy dictionary aligned 1:1 with {@link toolviewZh}. */
export const toolviewEn: Readonly<Record<ToolViewLocaleKey, string>> = {
  inspectCall: 'Inspect',
  statusPreparing: 'Preparing',
  statusRunning: 'Running',
  statusDone: 'Done',
  statusError: 'Failed',
  statusStopped: 'Stopped',
  statusCancelled: 'Cancelled',
  statusDiscarded: 'Discarded',
  statusBlocked: 'Blocked',
  statusApplied: 'Applied',
  statusDraft: 'Draft pending',
  statusActive: 'Active',
  statusQueued: 'Queued',
  statusSent: 'Sent',
  statusEmpty: 'No results',
  errorDetailFallback: 'Tool execution failed. Expand for details or retry.',
  stoppedDetailFallback: 'This tool call was interrupted before completion.',
  memorySearchTitle: 'Search memories',
  memorySearchEmpty: 'No matching memories',
  memoryForgetSingle: 'Forgot 1 memory',
  memoryForgetCount: 'Forgot {count} memories',
  memoryForgetPreparing: 'Forgetting {count} memories',
  memoryForgetDetailCount: 'Forgot {count} long-term memories and their linked history.',
  memoryForgetCancelledDetail: 'Forget request cancelled; existing memories remain intact.',
  memoryDiscardedDetail: 'Discarded as low-value noise; not saved to long-term memory.',
  memoryCancelledDetail: 'Write cancelled; no changes were saved.',
  memoryContentLabel: 'Content',
  memoryCategoryLabel: 'Category',
  memoryDomainLabel: 'Domain',
  memoryScopeLabel: 'Scope',
  memoryTopicLabel: 'Topic',
  memoryReasonLabel: 'Note',
  memoryIndexTitle: 'Memory topic index',
  memoryIndexSummary: '{active} memories · {buckets} topics',
  memoryIndexSummaryHealth: '{active} memories · {buckets} topics · Health {score}%',
  memoryIndexActiveLabel: 'Active memories',
  memoryIndexBucketsLabel: 'Topic buckets',
  memoryIndexHealthLabel: 'Health score',
  memoryIndexBucketMeta: '{domain} · {count}',
  memoryIndexEmpty: 'Memory index is empty',
  memoryIndexMoreBuckets: '{count} more topics not shown.',
  healthGradeHealthy: 'Healthy',
  healthGradeAttention: 'Needs attention',
  healthGradeRotRisk: 'Needs cleanup',
  memoryDraftTitle: 'Stage memory draft',
  memoryDraftPending: 'Draft pending',
  memoryReviewTitle: 'Review memory drafts',
  memoryReviewSummary: 'Approved {approved} · Rejected {rejected}',
  memoryReviewSummaryKept: 'Approved {approved} · Rejected {rejected} · Kept {kept}',
  memoryReviewPreparing: 'Reviewing {count} drafts',
  memoryReviewApprovedLabel: 'Approved',
  memoryReviewRejectedLabel: 'Rejected',
  memoryReviewKeptLabel: 'Kept as draft',
  memoryReviewNoChange: 'No draft status changes',
  recentNoteTitle: 'Recent note',
  recentNoteSession: 'This session',
  recentNoteShared: 'Shared across sessions',
  studyReviewTitle: 'Study review',
  studyReviewSummary: 'Rating: {rating}',
  studyReviewSummaryNext: 'Rating: {rating} · Next {next}',
  studyReviewRatingLabel: 'Recall rating',
  studyReviewMasteryLabel: 'Mastery',
  studyReviewNextLabel: 'Next review',
  studyReviewStabilityLabel: 'Stability',
  studyReviewRepsLabel: 'Reviews',
  studyReviewPromoted: 'Promoted to mastered',
  studyReviewDays: '{days} days',
  studyReviewRepsValue: '{count}',
  ratingAgain: 'Again',
  ratingHard: 'Hard',
  ratingGood: 'Good',
  ratingEasy: 'Easy',
  masteryWeak: 'Needs practice',
  masteryReviewing: 'Reviewing',
  masteryMastered: 'Mastered',
  masteryResolved: 'Resolved',
  experienceListTitle: 'Experience candidates',
  experienceRememberTitle: 'Record experience',
  experienceCandidatesCount: '{count} candidates',
  experienceCandidatesEmpty: 'No candidates available',
  experienceAllowsShared: 'Shared experience eligible',
  experienceAssistantOnly: 'Assistant experience',
  proposeTitle: 'Memory proposal',
  proposeEvidenceLabel: 'Evidence',
  proposeEvidenceCount: '{count} references',
  domainDaily: 'Daily',
  domainProject: 'Project',
  domainStudy: 'Study',
  categoryUserFact: 'User fact',
  categoryAiBackground: 'Assistant background',
  categorySharedExperience: 'Shared experience',
  scopeGlobal: 'Global',
  scopeWorkspace: 'Workspace',
  scopeSession: 'This session',
  companionGetTitle: 'Companion state',
  companionGetPersonaLabel: 'Companion',
  companionGetDescLabel: 'Profile',
  companionGetMoodLabel: 'Mood',
  companionGetVitalsLabel: 'Vitals',
  companionGetPostureLabel: 'Posture',
  companionGetGrowthLabel: 'Growth traits',
  companionGetGrowthCount: '{count}',
  companionGetSilentTag: 'Silent',
  companionGetPinnedTag: 'Pinned',
  companionGetDisabledTag: 'Disabled',
  companionProfileTitle: 'Update companion profile',
  companionProfileChangedLabel: 'Updated fields',
  companionProfileFieldName: 'Name',
  companionProfileFieldDesc: 'Description',
  companionProfileFieldLength: 'Reply length',
  companionProfileFieldSass: 'Sass level',
  companionProfileFieldPlayfulness: 'Playfulness',
  companionProfileFieldProactivity: 'Proactivity',
  companionProfileFieldCute: 'Cuteness',
  companionProfileFieldAction: 'Text actions',
  companionProfileFieldSwear: 'Speech style',
  companionProfileFieldFiller: 'Fillers',
  companionProfileFieldSelfMock: 'Self-mockery',
  companionProfileFieldCustom: 'Custom tone',
  companionProfileFieldAddresses: 'Nicknames',
  companionGrowthTitle: 'Companion growth',
  companionGrowthActionLabel: 'Action',
  companionGrowthLayerLabel: 'Layer',
  companionGrowthStreamLabel: 'Stream',
  companionGrowthTotalLabel: 'Total traits',
  companionGrowthNotRetained: 'Not retained',
  companionGrowthIncognito: 'Skipped (incognito)',
  growthActionAdd: 'Add',
  growthActionEdit: 'Edit',
  growthActionRemove: 'Remove',
  growthLayerEvidence: 'Evidence',
  growthLayerPattern: 'Pattern',
  growthLayerTrait: 'Trait',
  growthStreamTrait: 'Growth trait',
  growthStreamInsight: 'Subjective insight',
  companionMoodTitle: 'Companion mood',
  companionMoodLabel: 'Mood',
  companionMoodDeltaLabel: 'Delta',
  companionMoodStateLabel: 'Current',
  moodDimEnergy: 'Energy',
  moodDimWarmth: 'Warmth',
  moodDimCalm: 'Calm',
  companionVitalsTitle: 'Companion vitals',
  companionVitalsEventLabel: 'Event',
  companionVitalsStateLabel: 'Condition',
  companionVitalsMetricsLabel: 'Metrics',
  companionVitalsHintsLabel: 'Hints',
  vitalsEventAte: 'Meal',
  vitalsEventDrank: 'Hydrated',
  vitalsEventSlept: 'Rest / Sleep',
  vitalsEventStayedUp: 'Stayed up',
  vitalsSatiety: 'Satiety',
  vitalsHydration: 'Hydration',
  vitalsEnergy: 'Energy',
  companionPostureTitle: 'Temporary posture',
  companionPostureLabel: 'Tone',
  companionPostureConstraints: '{count} constraints',
  companionLifeReadTitle: 'Companion life',
  companionLifeWriteTitle: 'Update companion life',
  companionLifeKindLabel: 'Kind',
  companionLifeDateLabel: 'Date',
  companionLifeSummaryDiary: '{count} diaries',
  companionLifeSummaryReview: '{count} reviews',
  companionLifeSummaryPromise: '{count} promises',
  companionLifeSummaryPlan: '{count} schedule items',
  companionLifeScheduleHours: 'Wake {wake}:00 · Sleep {sleep}:00',
  companionLifeEmpty: 'No life records yet',
  lifeKindDiary: 'Diary',
  lifeKindDiaryEdit: 'Edit diary',
  lifeKindReview: 'Review',
  lifeKindPromise: 'Promise',
  lifeKindPromiseStatus: 'Promise status',
  lifeKindPromiseRemove: 'Remove promise',
  lifeKindSchedule: 'Schedule',
  lifeKindDayplan: 'Day plan',
  promiseStatusDone: 'Kept',
  promiseStatusMissed: 'Missed',
  promiseStatusPending: 'Pending',
  companionBodyTitle: 'Companion body',
  companionBodyActionLabel: 'Action',
  companionBodyPhaseLabel: 'Cycle phase',
  companionBodyPhysicalLabel: 'Physical',
  companionBodyHormonesLabel: 'Rhythm metrics',
  companionBodySymptomsLabel: 'Notes',
  companionBodyDisabled: 'Simulation off',
  bodyActionGet: 'Read state',
  bodyActionComfort: 'Comfort',
  bodyActionAnnoy: 'Annoy',
  bodyActionCalm: 'Calm',
  bodyActionReroll: 'Refresh',
  companionTodoTitle: 'Personal to-dos',
  companionTodoListSummary: '{total} total ({pending} pending)',
  companionTodoEmpty: 'No to-dos yet',
  companionTodoAdded: 'Added',
  companionTodoUpdated: 'Updated',
  companionTodoCompleted: 'Completed',
  companionTodoRemoved: 'Removed',
  companionTodoDueLabel: 'Due',
  qqContactsTitle: 'QQ contacts',
  qqContactsSummary: '{count} contacts',
  qqContactsEmpty: 'No matching contacts',
  qqContactsGatewayLabel: 'Gateway',
  qqContactsCountLabel: 'Matches',
  qqContactsQueryLabel: 'Filter',
  qqContactsMore: '{count} more contacts not shown.',
  qqSendTitle: 'Send QQ message',
  qqSendRecipientLabel: 'Recipient',
  qqSendMessageLabel: 'Message',
  qqSendTimeLabel: 'Sent at',
  qqTypePrivate: 'QQ Friend',
  qqTypeGroup: 'QQ Group',
  qqTypeAll: 'All',
  qqGatewayConnected: 'Connected',
  qqGatewayConnecting: 'Connecting',
  qqGatewayDisconnected: 'Disconnected',
  qqGatewayError: 'Error',
}

/**
 * Detect UI locale (`'zh'` or `'en'`) from a locale code or a translated probe string such as `t('close')`.
 * @param probe - Locale tag or translated string.
 * @returns `'en'` for English tags/text, otherwise `'zh'`.
 */
export function detectToolViewLocale(probe: string): ToolViewLocale {
  const trimmed = probe.trim()
  if (trimmed.length === 0 || trimmed === 'close') return 'zh'
  const lower = trimmed.toLowerCase()
  if (lower === 'en' || lower.startsWith('en-')) return 'en'
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh'
  return /[\u4e00-\u9fff]/u.test(trimmed) ? 'zh' : 'en'
}

/**
 * Translate a toolview locale key with placeholder interpolation.
 * @param locale - Target locale (`'zh'` or `'en'`).
 * @param key - Dictionary key from {@link toolviewZh}.
 * @param params - Optional interpolation parameters.
 * @returns Localized display string.
 */
export function translateToolView(
  locale: ToolViewLocale,
  key: ToolViewLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = locale === 'en' ? toolviewEn : toolviewZh
  let out: string = dict[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      out = out.replaceAll(`{${name}}`, String(value))
    }
  }
  return out
}

function useFallbackDisclosure(): ReturnType<UseDisclosureLike> {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => {
    setExpanded(prev => !prev)
  }, [])
  return { expanded, setExpanded, toggle }
}

/**
 * Call `props.useDisclosure` when supplied by `ui-tool`, falling back safely to local state in direct unit tests.
 * @param useDisclosure - Optional disclosure hook injected by `ui-tool`.
 * @returns Disclosure state and toggle handler.
 */
export function useSafeToolDisclosure(useDisclosure?: UseDisclosureLike): ReturnType<UseDisclosureLike> {
  const activeHook = useDisclosure ?? useFallbackDisclosure
  return activeHook()
}

/**
 * Resolve base execution lifecycle status from tool phase and block error fields.
 * @param phase - Tool call phase (`'preparing' | 'start' | 'result'`).
 * @param block - Tool call block payload.
 * @returns Normalized {@link AvenloToolStatus}.
 */
export function resolveBaseToolStatus(
  phase: 'preparing' | 'start' | 'result',
  block: ToolBlockLike,
): AvenloToolStatus {
  if (phase === 'preparing') return 'preparing'
  if (phase === 'start') return 'running'
  if (block.error?.code === 'interrupted') return 'stopped'
  if (block.isError === true) return 'error'
  return 'done'
}

/**
 * Return the localized status pill label for non-done lifecycle states (`preparing`/`running`/`stopped`/`error`).
 * @param locale - Target locale.
 * @param status - Resolved tool status.
 * @returns Localized status label, or `undefined` for normal `'done'` state.
 */
export function lifecycleStatusLabel(locale: ToolViewLocale, status: AvenloToolStatus): string | undefined {
  if (status === 'preparing') return translateToolView(locale, 'statusPreparing')
  if (status === 'running') return translateToolView(locale, 'statusRunning')
  if (status === 'stopped') return translateToolView(locale, 'statusStopped')
  if (status === 'error') return translateToolView(locale, 'statusError')
  return undefined
}

/**
 * Parse raw tool arguments JSON from `block.call?.argsRaw` or `block.argsRaw`.
 * @param block - Tool call block.
 * @returns Parsed plain record or `null`.
 */
export function parseRawToolArgs(block: ToolBlockLike): Record<string, unknown> | null {
  const raw = block.call?.argsRaw ?? block.argsRaw
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
  return parseToolJsonObject(raw)
}

/**
 * Read a string argument from streaming `block.args.text` or settled raw JSON args.
 * @param block - Tool call block.
 * @param keys - Primary key and optional camelCase/snake_case alias keys.
 * @returns Trimmed string value or `undefined`.
 */
export function readToolArgString(block: ToolBlockLike, ...keys: readonly string[]): string | undefined {
  const args = block.args
  if (args !== undefined && typeof args.text === 'function') {
    for (const key of keys) {
      const value = args.text(key)
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
  }
  const rawObj = parseRawToolArgs(block)
  if (rawObj !== null) {
    for (const key of keys) {
      const candidate = rawObj[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    }
  }
  return undefined
}

/**
 * Read a non-string argument from streaming `block.args.value` or settled raw JSON args.
 * @param block - Tool call block.
 * @param keys - Primary key and optional alias keys.
 * @returns Argument value or `undefined`.
 */
export function readToolArgValue(block: ToolBlockLike, ...keys: readonly string[]): unknown {
  const args = block.args
  if (args !== undefined && typeof args.value === 'function') {
    for (const key of keys) {
      const value = args.value(key)
      if (value !== undefined) return value
    }
  }
  if (args !== undefined && typeof args.text === 'function') {
    for (const key of keys) {
      const text = args.text(key)
      if (text !== undefined) return text
    }
  }
  const rawObj = parseRawToolArgs(block)
  if (rawObj !== null) {
    for (const key of keys) {
      if (rawObj[key] !== undefined) return rawObj[key]
    }
  }
  return undefined
}

/**
 * Collect all top-level argument key-value pairs available on a tool block.
 * @param block - Tool call block.
 * @returns Plain object of discovered arguments.
 */
export function collectToolArgsRecord(block: ToolBlockLike): Record<string, unknown> {
  const rawObj = parseRawToolArgs(block)
  if (rawObj !== null) return rawObj
  const args = block.args
  if (args === undefined || typeof args.keys !== 'function') return {}
  const record: Record<string, unknown> = {}
  for (const key of args.keys()) {
    const text = typeof args.text === 'function' ? args.text(key) : undefined
    if (text !== undefined) {
      record[key] = text
      continue
    }
    const val = typeof args.value === 'function' ? args.value(key) : undefined
    if (val !== undefined) record[key] = val
  }
  return record
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
const HEX64_RE = /\b[0-9a-f]{64}\b/giu

function sanitizeErrorText(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(UUID_RE, '')
    .replace(HEX64_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned.length === 0) return fallback
  return truncateInline(cleaned, 240)
}

function extractJsonErrorField(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
    return parsed.message.trim()
  }
  if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
    return parsed.error.trim()
  }
  if (typeof parsed.reason === 'string' && parsed.reason.trim().length > 0) {
    return parsed.reason.trim()
  }
  return undefined
}

function extractCleanErrorText(raw: string, fallback: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return fallback
  const parsed = parseToolJsonObject(trimmed)
  if (parsed !== null) {
    const msg = extractJsonErrorField(parsed)
    return msg !== undefined ? sanitizeErrorText(msg, fallback) : fallback
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return fallback
  }
  return sanitizeErrorText(trimmed, fallback)
}

/**
 * Extract a concise human-readable error or interruption message from a tool block.
 * @param block - Tool call block.
 * @param fallback - Fallback localized message when no detail is recorded.
 * @returns Clean error text within 240 code units.
 */
export function extractToolErrorMessage(block: ToolBlockLike, fallback: string): string {
  const reason = block.error?.reason?.trim()
  if (reason !== undefined && reason.length > 0) {
    return extractCleanErrorText(reason, fallback)
  }
  const rawText = extractFirstTextContent(block.content).trim()
  return extractCleanErrorText(rawText, fallback)
}

const DATE_TIME_ZH = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const DATE_TIME_EN = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const DATE_ONLY_ZH = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const DATE_ONLY_EN = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
})

/**
 * Format an epoch millisecond timestamp or ISO date string into a localized human-readable date/time.
 * @param value - Unix ms number or ISO date string.
 * @param locale - Target locale (`'zh'` or `'en'`).
 * @param dateOnly - When `true`, omit clock time.
 * @returns Clean formatted date string, or empty string when invalid.
 */
export function formatToolDate(value: unknown, locale: ToolViewLocale, dateOnly = false): string {
  let ms: number | null = null
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    ms = value
  } else if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) ms = parsed
  }
  if (ms === null) return ''
  const date = new Date(ms)
  if (dateOnly) {
    return (locale === 'en' ? DATE_ONLY_EN : DATE_ONLY_ZH).format(date)
  }
  return (locale === 'en' ? DATE_TIME_EN : DATE_TIME_ZH).format(date)
}

/**
 * Localize a memory domain enum value (`daily` / `project` / `study`).
 * @param domain - Raw domain identifier.
 * @param locale - Target locale.
 * @returns Localized label or empty string.
 */
export function formatDomainLabel(domain: unknown, locale: ToolViewLocale): string {
  if (domain === 'daily') return translateToolView(locale, 'domainDaily')
  if (domain === 'project') return translateToolView(locale, 'domainProject')
  if (domain === 'study') return translateToolView(locale, 'domainStudy')
  return ''
}

/**
 * Localize a memory category enum value (`user_fact` / `ai_background` / `shared_experience`).
 * @param category - Raw category identifier.
 * @param locale - Target locale.
 * @returns Localized label or empty string.
 */
export function formatCategoryLabel(category: unknown, locale: ToolViewLocale): string {
  if (category === 'user_fact') return translateToolView(locale, 'categoryUserFact')
  if (category === 'ai_background') return translateToolView(locale, 'categoryAiBackground')
  if (category === 'shared_experience') return translateToolView(locale, 'categorySharedExperience')
  return ''
}

/**
 * Localize a memory scope string or `{ kind }` object.
 * @param scope - Raw scope string or object.
 * @param locale - Target locale.
 * @returns Localized label or empty string.
 */
export function formatScopeLabel(scope: unknown, locale: ToolViewLocale): string {
  let kind: unknown
  if (typeof scope === 'string') {
    kind = scope
  } else if (isPlainRecord(scope)) {
    kind = scope.kind
  }
  if (kind === 'global') return translateToolView(locale, 'scopeGlobal')
  if (kind === 'workspace') return translateToolView(locale, 'scopeWorkspace')
  if (kind === 'session') return translateToolView(locale, 'scopeSession')
  if (kind === 'shared') return translateToolView(locale, 'recentNoteShared')
  return ''
}
