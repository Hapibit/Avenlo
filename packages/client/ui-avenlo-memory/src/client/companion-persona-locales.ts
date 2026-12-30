/** Localized Chinese/English UI copy dedicated to PersonaTree review, local rhythm, summary, and BodyPane upgrades. */

/** Supported UI languages for companion persona & body sub-modules. */
export type PersonaUiLocale = 'zh' | 'en'

const LOCALE_ZH: PersonaUiLocale = 'zh'
const LOCALE_EN: PersonaUiLocale = 'en'

/**
 * Detect UI locale from any already-translated string (such as `t('close')` or `t('lifeCancel')`).
 * @param sample - Sample localized copy from the active translator.
 * @returns `'zh'` when CJK ideographs are present, otherwise `'en'`.
 */
export function detectLocaleFromCopy(sample: string): PersonaUiLocale {
  return /[\u4e00-\u9fff]/u.test(sample) ? LOCALE_ZH : LOCALE_EN
}

/** Chinese copy for companion persona insights, evidence review, rhythm transparency, and body polish. */
export const personaUiZh = {
  growthFriendlyLimits: '默认最多保留 12 条成长印象，优先参考最贴近当前相处的 8 条。',
  growthChooseConversation: '请先从左侧打开一个对话，再整理成长印象。',
  growthEvolveAllFriendlyHint: '依次回顾各个已打开的对话，总计最多整理 3 条成长印象。',
  personaTreeRegionAria: '搭子成长关联记忆复核',
  personaTreeReviewBannerTitle: '有 {count} 条搭子习惯关联的记忆已变更，请确认是否保留',
  personaTreeReviewBreakdown: '{review} 条待复核 · {demoted} 条已降权',
  personaTreeReviewOnlyCount: '{count} 条待复核',
  personaTreeDemotedOnlyCount: '{count} 条已降权',
  personaTreeReviewExplain: '当你遗忘或更正相关记忆后，依赖它们的成长印象会被标记待复核或自动降权，你可以决定保留或移出。',
  personaTreeHealthySummary: '成长关联记忆均已核对（特质 {traits} · 规律 {patterns} · 证据 {evidences}）',
  personaTreeEvolvedTitle: '已演化出的印象与规律',
  personaTreeEvolvedCount: '{count} 条',
  personaTreeEvolvedEvidenceCount: '基于 {count} 条记忆证据',
  personaTreeEvolvedPinned: '已置顶',
  personaTreeEvolvedGrounded: '已核对',
  personaTreeEvolvedShowMore: '展开其余 {count} 条印象与规律',
  personaTreeLayerTrait: '特质',
  personaTreeLayerPattern: '规律',
  personaTreeLayerEvidence: '证据',
  personaTreeStreamInsight: '主观洞察',
  personaTreeStatusNeedsReview: '待复核',
  personaTreeStatusDemoted: '已降权',
  personaTreeInvalidatedCount: '{count} 条关联记忆已变更',
  personaTreeConfirmKeep: '确认保留',
  personaTreeConfirming: '保留中…',
  personaTreeRemove: '移出成长',
  personaTreeRemoving: '移出中…',
  personaTreeKeptFeedback: '已确认保留该条成长印象。',
  personaTreeRemovedFeedback: '已从成长记录中移出该条印象。',
  personaTreeLoading: '正在检查成长关联记忆状态…',
  personaTreeLoadFailed: '暂时无法读取成长溯源状态，请重试。',
  personaTreeActionFailed: '处理复核操作失败，请稍后重试。',
  personaTreeRetry: '重新读取',

  rhythmCardTitle: '本机作息节律',
  rhythmCardSubtitle: '仅在本机脱敏统计活跃时段，不记录窗口标题、网址或应用名。',
  rhythmRecordedSummary: '近 {days} 天脱敏节律，仅存本机',
  rhythmZeroBadge: '暂未记录 · 仅存本机',
  rhythmLoading: '正在读取本机节律摘要…',
  rhythmLoadFailed: '暂时无法读取本机节律摘要，请重试。',
  rhythmRetry: '重新读取',
  rhythmActiveHoursLabel: '活跃时段',
  rhythmPeakFocusLabel: '专注高峰',
  rhythmPeakRelaxLabel: '轻松时段',
  rhythmSampleMeta: '样本覆盖 {days} 天 · {buckets} 个小时段',
  rhythmWindowNone: '暂未形成明显时段',
  rhythmEmptyTitle: '尚未积累足够节律样本',
  rhythmEmptyHint: '开启桌面陪伴感知后，仅在本机按小时汇总粗粒度活跃分布；积累至少 2 天（6 个活跃时段）后会自动呈现。',
  rhythmPartialHint: '当前已在本机记录 {days} 天（{buckets} 个活跃时段），达到 2 天且 6 个时段后将生成完整节律提示。',
  rhythmClearAction: '清空本机节律记录',
  rhythmClearEmptyHint: '当前本机没有可清空的节律记录',
  rhythmClearConfirmPrompt: '确认清空本机保存的近 7 天脱敏节律记录？清空后将重新从零积累。',
  rhythmClearConfirmBtn: '确认清空',
  rhythmClearingBtn: '清空中…',
  rhythmClearCancelBtn: '取消',
  rhythmClearedDone: '已清空本机节律记录。',
  rhythmClearedDoneWithDays: '已清空本机节律记录（共清除 {days} 天数据）。',
  rhythmClearFailed: '清空本机节律记录失败，请稍后重试。',

  bodyInteractionStatsLabel: '相处互动',
  bodyStatPet: '摸头 {count} 次',
  bodyStatSoothe: '哄过 {count} 次',
  bodyStatTreat: '投喂 {count} 次',
  bodyStatFirstMet: '相遇于 {date}',
  bodyCycleDisabledNotice: '已关闭「启用身体状态」，当前仅展示日常心情与基础状态；开启后即可使用即时互动与可选周期。',
  bodyActionsNeedEnabled: '开启下方「启用身体状态」后即可进行即时互动',
  bodyMoodActionsNeedEnabled: '在「生活设置」中开启「心情系统」后即可调整情绪状态',
  bodyCycleNotStartedBanner: '未开启生理周期记录 · 如需开启可填写起始日',
  bodyCycleNotStartedHint: '留空时不会生成周期日历或相关不适感受，日常心情与互动不受影响。',
  bodyRerollNeedsCycle: '填写生理周期起始日后可重新感受今日周期体感',
  bodyAdvancedPromptsExtra: '高级自定义提示（可选）',
  bodyExtraPromptDailyHint: '仅今日生效，跨天自动清空',
  bodySyncedState: '已同步',
  bodyUnsavedState: '有未保存的修改（{count} 项）',
  bodyDiscardChanges: '放弃修改',

  summaryMoodReasonHeading: '心情近因',
  summaryPostureHeading: '当前互动方式',
  trialDirtyDisabledTooltip: '请先保存或放弃当前修改后再试说',
  trialUnavailableTooltip: '当前环境暂不支持试说',
} as const

/** Locale keys owned by {@link personaUiZh} and {@link personaUiEn}. */
export type PersonaUiKey = keyof typeof personaUiZh

/** English copy paired 1:1 with {@link personaUiZh}. */
export const personaUiEn: Readonly<Record<PersonaUiKey, string>> = {
  growthFriendlyLimits: 'Keeps up to 12 growth notes by default, prioritizing the 8 most relevant to your chats.',
  growthChooseConversation: 'Open a conversation in the sidebar before organizing growth notes.',
  growthEvolveAllFriendlyHint: 'Reviews open conversations in sequence and proposes up to 3 growth notes in total.',
  personaTreeRegionAria: 'Growth evidence review',
  personaTreeReviewBannerTitle: '{count} companion growth note(s) reference changed memories. Confirm whether to keep them.',
  personaTreeReviewBreakdown: '{review} pending review · {demoted} demoted',
  personaTreeReviewOnlyCount: '{count} pending review',
  personaTreeDemotedOnlyCount: '{count} demoted',
  personaTreeReviewExplain: 'When linked memories are forgotten or corrected, dependent growth notes are flagged or demoted until you confirm or remove them.',
  personaTreeHealthySummary: 'All growth notes are grounded ({traits} traits · {patterns} patterns · {evidences} evidence)',
  personaTreeEvolvedTitle: 'Evolved impressions & patterns',
  personaTreeEvolvedCount: '{count}',
  personaTreeEvolvedEvidenceCount: 'Based on {count} memory evidence(s)',
  personaTreeEvolvedPinned: 'Pinned',
  personaTreeEvolvedGrounded: 'Grounded',
  personaTreeEvolvedShowMore: 'Show {count} more impressions & patterns',
  personaTreeLayerTrait: 'Trait',
  personaTreeLayerPattern: 'Pattern',
  personaTreeLayerEvidence: 'Evidence',
  personaTreeStreamInsight: 'Subjective insight',
  personaTreeStatusNeedsReview: 'Needs review',
  personaTreeStatusDemoted: 'Demoted',
  personaTreeInvalidatedCount: '{count} linked memory(ies) changed',
  personaTreeConfirmKeep: 'Confirm & keep',
  personaTreeConfirming: 'Keeping…',
  personaTreeRemove: 'Remove',
  personaTreeRemoving: 'Removing…',
  personaTreeKeptFeedback: 'Confirmed and kept this growth note.',
  personaTreeRemovedFeedback: 'Removed this growth note.',
  personaTreeLoading: 'Checking growth evidence status…',
  personaTreeLoadFailed: 'Could not load growth evidence status. Try again.',
  personaTreeActionFailed: 'Could not complete the review action. Try again.',
  personaTreeRetry: 'Retry',

  rhythmCardTitle: 'Local desktop rhythm',
  rhythmCardSubtitle: 'Tracks coarse activity hours on this device only, never window titles, URLs, or app names.',
  rhythmRecordedSummary: '{days} day(s) of anonymized rhythm · local only',
  rhythmZeroBadge: 'No records yet · local only',
  rhythmLoading: 'Loading local rhythm summary…',
  rhythmLoadFailed: 'Could not load local rhythm summary. Try again.',
  rhythmRetry: 'Retry',
  rhythmActiveHoursLabel: 'Active hours',
  rhythmPeakFocusLabel: 'Peak focus',
  rhythmPeakRelaxLabel: 'Relaxed windows',
  rhythmSampleMeta: '{days} sample day(s) · {buckets} active hour buckets',
  rhythmWindowNone: 'No clear peak yet',
  rhythmEmptyTitle: 'Not enough rhythm samples yet',
  rhythmEmptyHint: 'With desktop awareness enabled, coarse hourly activity is summarized locally after at least 2 days (6 active hour buckets).',
  rhythmPartialHint: 'Recorded {days} day(s) ({buckets} active hour buckets) locally; a full rhythm summary appears after 2 days and 6 active hours.',
  rhythmClearAction: 'Clear local rhythm data',
  rhythmClearEmptyHint: 'No local rhythm records to clear',
  rhythmClearConfirmPrompt: 'Clear the past 7 days of local anonymized rhythm records? Sampling will start fresh.',
  rhythmClearConfirmBtn: 'Confirm clear',
  rhythmClearingBtn: 'Clearing…',
  rhythmClearCancelBtn: 'Cancel',
  rhythmClearedDone: 'Cleared local rhythm records.',
  rhythmClearedDoneWithDays: 'Cleared local rhythm records ({days} day(s) removed).',
  rhythmClearFailed: 'Could not clear local rhythm records. Try again.',

  bodyInteractionStatsLabel: 'Shared moments',
  bodyStatPet: 'Petted {count}×',
  bodyStatSoothe: 'Comforted {count}×',
  bodyStatTreat: 'Treats {count}×',
  bodyStatFirstMet: 'Met on {date}',
  bodyCycleDisabledNotice: 'Body state is turned off. Daily mood and core vitals remain visible; re-enable it below to use quick interactions and optional cycle cues.',
  bodyActionsNeedEnabled: 'Turn on “Enable body state” below to use quick body interactions',
  bodyMoodActionsNeedEnabled: 'Turn on “Mood system” in Life settings to use mood interactions',
  bodyCycleNotStartedBanner: 'Cycle tracking is off · Set a start date below if you want to enable it',
  bodyCycleNotStartedHint: 'Leave empty to skip cycle calendars and symptoms; daily mood and quick interactions stay unaffected.',
  bodyRerollNeedsCycle: 'Set a cycle start date before rerolling cycle feelings',
  bodyAdvancedPromptsExtra: 'Advanced custom prompts (optional)',
  bodyExtraPromptDailyHint: 'Today only · clears automatically after midnight',
  bodySyncedState: 'Synced',
  bodyUnsavedState: 'Unsaved changes ({count})',
  bodyDiscardChanges: 'Discard changes',

  summaryMoodReasonHeading: 'Mood note',
  summaryPostureHeading: 'Current interaction posture',
  trialDirtyDisabledTooltip: 'Save or discard your pending changes before trying a reply',
  trialUnavailableTooltip: 'Reply preview is currently unavailable',
}

/**
 * Format a localized string from {@link personaUiZh} or {@link personaUiEn} with simple `{param}` substitution.
 * @param locale - Active UI locale (`'zh'` or `'en'`).
 * @param key - Copy key to resolve.
 * @param params - Optional placeholder substitutions.
 * @returns Formatted localized string.
 */
export function tp(
  locale: PersonaUiLocale,
  key: PersonaUiKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  let text: string = locale === 'zh' ? personaUiZh[key] : personaUiEn[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}
