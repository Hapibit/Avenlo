import { translateQqErrorCode, type QqLocale } from './errors.ts'

/** Scope filter values supported by `QqMemoriesCard`. */
export type QqMemoryScopeFilter = 'all' | 'owner_main' | 'social_dm' | 'social_group'

/** Typed localized copy seat consumed by `QqProactiveSection`. */
export interface QqProactiveCopy {
  readonly sectionTitle: string
  readonly sectionSubtitle: string
  readonly statusEnabled: string
  readonly statusDisabled: string
  readonly statusQuietHours: string
  readonly tensionProgressAria: string
  readonly enableCheck: string
  readonly thresholdLabel: string
  readonly thresholdHint: string
  readonly rateLabel: string
  readonly rateHint: string
  readonly minIntervalLabel: string
  readonly minIntervalHint: string
  readonly quietHoursLabel: string
  readonly quietStartAria: string
  readonly quietEndAria: string
  readonly quietSeparator: string
  readonly quietEqualHint: string
  readonly quietRangeHint: string
  readonly tensionLabel: string
  readonly triggerNowButton: string
  readonly triggeringNowButton: string
  readonly saveBeforeTriggerError: string
  readonly ownerAddressSyncNote: string
  tensionReadout(tension: number, threshold: number): string
  tensionProgressText(tension: number, threshold: number): string
  rateValueText(rate: number): string
  hourOptionLabel(hour: number): string
  sentReceipt(text?: string): string
  skippedReceipt(reasonText: string): string
}

/** Typed localized copy seat consumed by `QqMemoriesCard`. */
export interface QqMemoriesCopy {
  readonly cardTitle: string
  readonly searchLabel: string
  readonly searchPlaceholder: string
  readonly scopeFilterAria: string
  readonly extractScopeLabel: string
  readonly extractButton: string
  readonly extractingButton: string
  readonly listAria: string
  readonly bridgedToCoreLabel: string
  readonly deleteButton: string
  readonly deletingButton: string
  readonly loadingNote: string
  readonly emptyTitle: string
  readonly emptyBody: string
  readonly emptyFilteredBody: string
  readonly clearFilterButton: string
  readonly ownerDefaultName: string
  readonly assistantLabel: string
  readonly voiceLabel: string
  readonly deleteSuccessStatus: string
  readonly deleteNotFoundError: string
  countReadout(total: number, visible: number, filtered: boolean): string
  scopeFilterLabel(filter: QqMemoryScopeFilter, count: number): string
  scopeTypeLabel(scopeType: 'owner_main' | 'social_dm' | 'social_group'): string
  scopeTargetMeta(displayName: string, scopeType: 'owner_main' | 'social_dm' | 'social_group'): string
  extractOptionLabel(displayName: string, scopeType: 'owner_main' | 'social_dm' | 'social_group'): string
  extractSuccessStatus(count: number): string
  extractSkippedStatus(reasonText: string): string
}

const PROACTIVE_REASONS: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    sent: '已发送主动消息',
    ok: '已发送主动消息',
    sent_before_owner_rebound: '主动消息已在换绑主人 QQ 号前发出',
    already_running: '正在生成或发送主动消息，请稍候',
    disposed: 'QQ 分身服务正在关闭或重启',
    quiet_hours_active: '当前处于安静免打扰时段，已跳过本次主动找你',
    quiet_hours: '当前处于安静免打扰时段，已跳过本次主动找你',
    missing_verified_owner: '还没有填写并保存「你的 QQ 号」，无法确定主动发给谁',
    owner_qq_missing: '还没有填写并保存「你的 QQ 号」，无法确定主动发给谁',
    owner_rebound: '主人 QQ 号已变更，已取消旧会话的主动发送',
    gateway_not_connected: 'QQ 网关尚未连接，请先完成扫码登录',
    gateway_disconnected: 'QQ 网关尚未连接，请先完成扫码登录',
    not_connected: 'QQ 网关尚未连接，请先完成扫码登录',
    panic_silent_active: '当前处于免打扰模式，已暂停主动消息',
    silent_latch_active: '当前处于免打扰模式，已暂停主动消息',
    rate_limited: '触发频率限制，请稍后再试',
    llm_unavailable: '当前对话模型暂不可用，未能生成主动问候',
    min_interval_not_met: '距离上次主动找你还没过最短间隔',
    min_interval_active: '距离上次主动找你还没过最短间隔',
    below_tension_threshold: '还没到主动找你的时机',
    below_threshold: '还没到主动找你的时机',
    reachout_disabled: 'QQ 定时主动找我尚未开启',
    disabled: 'QQ 定时主动找我尚未开启',
    proactive_disabled: 'QQ 定时主动找我尚未开启',
    llm_empty_reply: '未能生成合适的开场白，已跳过本次发送',
    empty_reply: '未能生成合适的开场白，已跳过本次发送',
    unavailable: 'QQ 主动找我服务暂不可用',
  },
  en: {
    sent: 'Proactive message sent',
    ok: 'Proactive message sent',
    sent_before_owner_rebound: 'Proactive message was sent just before the owner QQ number changed',
    already_running: 'A proactive check-in is already in progress; please wait',
    disposed: 'QQ companion service is shutting down or restarting',
    quiet_hours_active: 'Currently inside quiet hours, so proactive reachout was skipped',
    quiet_hours: 'Currently inside quiet hours, so proactive reachout was skipped',
    missing_verified_owner: 'Your QQ number is not saved yet, so she cannot identify who to message',
    owner_qq_missing: 'Your QQ number is not saved yet, so she cannot identify who to message',
    owner_rebound: 'Your QQ number changed; cancelled the previous proactive check-in',
    gateway_not_connected: 'QQ gateway is disconnected; sign in with QR first',
    gateway_disconnected: 'QQ gateway is disconnected; sign in with QR first',
    not_connected: 'QQ gateway is disconnected; sign in with QR first',
    panic_silent_active: 'Do Not Disturb is active; proactive messages are paused',
    silent_latch_active: 'Do Not Disturb is active; proactive messages are paused',
    rate_limited: 'Rate limited; please wait a moment before retrying',
    llm_unavailable: 'Language model is currently unavailable to compose a message',
    min_interval_not_met: 'Minimum interval since the last proactive reachout has not elapsed yet',
    min_interval_active: 'Minimum interval since the last proactive reachout has not elapsed yet',
    below_tension_threshold: 'Check-in readiness has not reached the trigger threshold yet',
    below_threshold: 'Check-in readiness has not reached the trigger threshold yet',
    reachout_disabled: 'Scheduled QQ proactive reachouts are turned off',
    disabled: 'Scheduled QQ proactive reachouts are turned off',
    proactive_disabled: 'Scheduled QQ proactive reachouts are turned off',
    llm_empty_reply: 'No suitable opening message was generated; skipped',
    empty_reply: 'No suitable opening message was generated; skipped',
    unavailable: 'Proactive reachout service is currently unavailable',
  },
}

const EXTRACT_REASONS: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    extracted: '已从聊天中提炼新记忆',
    no_chat_messages: '这段聊天暂时没有可提炼的近期消息',
    no_recent_messages: '这段聊天暂时没有可提炼的近期消息',
    no_messages: '这段聊天暂时没有可提炼的近期消息',
    scope_empty: '这段聊天暂时没有可提炼的近期消息',
    missing_verified_owner: '还没有填写并保存「你的 QQ 号」，暂时无法提炼主人记忆',
    owner_rebound: '主人 QQ 号已变更，本次提炼已自动取消',
    disposed: 'QQ 分身服务正在关闭或重启，提炼已中止',
    too_few_messages: '近期对话条数还太少，多聊几句后再来提炼',
    empty_extraction: '近期对话里没有发现需要记住的新信息',
    no_new_memories: '近期对话里没有发现需要记住的新信息',
    no_extractable_facts: '近期对话里没有发现需要记住的新信息',
    llm_unavailable: '当前对话模型暂不可用，暂时无法提炼记忆',
    already_running: '正在提炼这段聊天的记忆，请稍候',
    invalid_scope: '请先选择一个有效的聊天对象',
    unavailable: 'QQ 记忆提炼服务暂不可用',
  },
  en: {
    extracted: 'Extracted new memories from chat',
    no_chat_messages: 'No recent messages in this chat to extract from',
    no_recent_messages: 'No recent messages in this chat to extract from',
    no_messages: 'No recent messages in this chat to extract from',
    scope_empty: 'No recent messages in this chat to extract from',
    missing_verified_owner: 'Your QQ number is not saved yet, so owner memories cannot be extracted',
    owner_rebound: 'Your QQ number changed during extraction; cancelled safely',
    disposed: 'QQ companion service is shutting down; extraction was cancelled',
    too_few_messages: 'Too few recent messages yet; chat a bit more first',
    empty_extraction: 'No new memorable facts were found in recent messages',
    no_new_memories: 'No new memorable facts were found in recent messages',
    no_extractable_facts: 'No new memorable facts were found in recent messages',
    llm_unavailable: 'Language model is currently unavailable for memory extraction',
    already_running: 'Memory extraction is already running for this chat',
    invalid_scope: 'Please select a valid conversation scope first',
    unavailable: 'QQ memory extraction service is currently unavailable',
  },
}

function formatLlmFailedReason(raw: string, locale: QqLocale): string {
  const detail = raw.slice('llm_failed:'.length).trim()
  if (detail) {
    const mapped = translateQqErrorCode(detail, locale)
    if (mapped !== detail && !/(?:llm_failed|send_failed):/iu.test(mapped)) return mapped
  }
  return locale === 'en'
    ? 'Model or network request failed; check your model settings and retry'
    : '模型服务或网络连接失败，请检查模型配置后重试'
}

/**
 * Translate a `triggerProactiveReachoutNow` reason code into localized plain language.
 * @param reason - Raw receipt reason code from Host.
 * @param locale - Active UI locale.
 * @returns Human-readable localized reason text.
 */
export function translateProactiveReason(reason: string, locale: QqLocale): string {
  const clean = reason.trim()
  if (!clean) return PROACTIVE_REASONS[locale].unavailable ?? ''
  const direct = PROACTIVE_REASONS[locale][clean] ?? PROACTIVE_REASONS[locale][clean.toLowerCase()]
  if (direct !== undefined) return direct
  if (/^rate_limited:/iu.test(clean)) return PROACTIVE_REASONS[locale].rate_limited ?? clean
  if (/^send_failed:/iu.test(clean)) {
    return locale === 'en'
      ? 'Failed to send proactive message; check QQ connection and retry'
      : '主动消息发送失败，请确认 QQ 连接正常后重试'
  }
  if (/^llm_failed:/iu.test(clean)) {
    return formatLlmFailedReason(clean, locale)
  }
  return translateQqErrorCode(clean, locale)
}

/**
 * Translate an `extractQqMemoriesNow` skip reason code into localized plain language.
 * @param reason - Raw extraction reason code from Host.
 * @param locale - Active UI locale.
 * @returns Human-readable localized reason text.
 */
export function translateExtractMemoryReason(reason: string, locale: QqLocale): string {
  const clean = reason.trim()
  if (!clean) return EXTRACT_REASONS[locale].unavailable ?? ''
  const direct = EXTRACT_REASONS[locale][clean] ?? EXTRACT_REASONS[locale][clean.toLowerCase()]
  if (direct !== undefined) return direct
  if (/^llm_failed:/iu.test(clean)) {
    return formatLlmFailedReason(clean, locale)
  }
  return translateQqErrorCode(clean, locale)
}

/**
 * Create a localized copy dictionary for `QqProactiveSection`.
 * @param locale - Active UI locale.
 * @returns Typed `QqProactiveCopy` dictionary.
 */
export function createQqProactiveTranslator(locale: QqLocale): QqProactiveCopy {
  if (locale === 'en') {
    return {
      sectionTitle: 'When She Reaches Out Proactively',
      sectionSubtitle: 'Sends a gentle check-in when you have been away for a while.',
      statusEnabled: 'Active',
      statusDisabled: 'Off',
      statusQuietHours: 'Quiet hours',
      tensionProgressAria: 'Check-in readiness progress',
      enableCheck: 'Enable scheduled proactive QQ check-ins',
      thresholdLabel: 'Proactive check-in frequency',
      thresholdHint: 'Lower values make her reach out more readily (50–99).',
      rateLabel: 'Longing pace when away',
      rateHint: 'How fast longing builds while you are away (0.2–2.5/min).',
      minIntervalLabel: 'Minimum interval (minutes)',
      minIntervalHint: 'At least 15–720 minutes between proactive messages.',
      quietHoursLabel: 'Quiet hours (Do Not Disturb)',
      quietStartAria: 'Quiet hours start hour',
      quietEndAria: 'Quiet hours end hour',
      quietSeparator: 'to',
      quietEqualHint: 'Same start and end hour means no quiet hours.',
      quietRangeHint: 'No scheduled proactive QQ check-ins during this window.',
      tensionLabel: 'Check-in readiness',
      triggerNowButton: 'Reach Out to Me Now',
      triggeringNowButton: 'Reaching out…',
      saveBeforeTriggerError: 'Could not save your current settings before reaching out. Check the fields or resolve any conflict and retry.',
      ownerAddressSyncNote: 'Once Your QQ Number is saved, replies and proactive check-ins automatically use your Companion nickname settings.',
      tensionReadout: (tension, threshold) => `${Math.round(tension)} / ${Math.round(threshold)}`,
      tensionProgressText: (tension, threshold) => `Check-in readiness ${Math.round(tension)} of ${Math.round(threshold)}`,
      rateValueText: rate => `${rate.toFixed(2)}/min`,
      hourOptionLabel: hour => `${String(hour).padStart(2, '0')}:00`,
      sentReceipt: text => (text ? `Sent to your QQ: "${text}"` : 'Proactive check-in sent to your QQ.'),
      skippedReceipt: reasonText => `Not sent: ${reasonText}`,
    }
  }
  return {
    sectionTitle: '她什么时候会主动找我',
    sectionSubtitle: '长时间没聊天时，会在合适的时间主动给你发一条消息。',
    statusEnabled: '已开启',
    statusDisabled: '已关闭',
    statusQuietHours: '安静时段中',
    tensionProgressAria: '想念与主动找你聊的进度',
    enableCheck: '开启 QQ 定时主动找我',
    thresholdLabel: '主动找你聊的频率',
    thresholdHint: '数值越低越容易主动找你（50–99，默认 85）',
    rateLabel: '久未联系的想念速度',
    rateHint: '离开后想念累积速度（0.2–2.5/分，默认 0.75/分）',
    minIntervalLabel: '最短间隔（分钟）',
    minIntervalHint: '两次主动找你之间的最短冷却时间（15–720 分钟）',
    quietHoursLabel: '安静免打扰时段',
    quietStartAria: '安静免打扰开始时间',
    quietEndAria: '安静免打扰结束时间',
    quietSeparator: '~',
    quietEqualHint: '起止时间相同，表示全天不设免打扰。',
    quietRangeHint: '该时段内不会触发定时主动找你。',
    tensionLabel: '想念值',
    triggerNowButton: '现在就让她找我',
    triggeringNowButton: '正在让她找你…',
    saveBeforeTriggerError: '未能在触发前保存当前设置，请先检查输入项或处理冲突后再试。',
    ownerAddressSyncNote: '填好「你的 QQ 号」后，她在 QQ 回复和主动找你时都会自动沿用「搭子 → 对我的称呼」设置。',
    tensionReadout: (tension, threshold) => `${Math.round(tension)} / ${Math.round(threshold)}`,
    tensionProgressText: (tension, threshold) => `当前想念 ${Math.round(tension)} / 目标 ${Math.round(threshold)}`,
    rateValueText: rate => `${rate.toFixed(2)}/分`,
    hourOptionLabel: hour => `${hour} 时`,
    sentReceipt: text => (text ? `已主动发给你：「${text}」` : '已发送一条主动问候到你的 QQ。'),
    skippedReceipt: reasonText => `本次未发送：${reasonText}`,
  }
}

/**
 * Create a localized copy dictionary for `QqMemoriesCard`.
 * @param locale - Active UI locale.
 * @returns Typed `QqMemoriesCopy` dictionary.
 */
export function createQqMemoriesTranslator(locale: QqLocale): QqMemoriesCopy {
  if (locale === 'en') {
    const scopeTypeLabel = (scopeType: 'owner_main' | 'social_dm' | 'social_group'): string => (
      scopeType === 'owner_main' ? 'Owner' : scopeType === 'social_group' ? 'Group' : 'Friend DM'
    )
    const scopeFilterName = (filter: QqMemoryScopeFilter): string => (
      filter === 'all' ? 'All' : filter === 'owner_main' ? 'Owner' : filter === 'social_group' ? 'Groups' : 'DMs'
    )
    return {
      cardTitle: 'Memories & Impressions from QQ Chats',
      searchLabel: 'Search QQ memories or contacts',
      searchPlaceholder: 'Search memory content or contact…',
      scopeFilterAria: 'Filter QQ memories by scope',
      extractScopeLabel: 'Chat to extract from',
      extractButton: 'Extract Memories from Chat',
      extractingButton: 'Extracting…',
      listAria: 'Saved QQ memories and impressions',
      bridgedToCoreLabel: 'Synced to Memory Book',
      deleteButton: 'Delete',
      deletingButton: 'Deleting…',
      loadingNote: 'Loading QQ memories…',
      emptyTitle: 'No QQ memories saved yet',
      emptyBody: 'Once Your QQ Number is set, owner chat memories bridge to your desktop Memory Book automatically. You can also click Extract Memories from Chat above.',
      emptyFilteredBody: 'No saved memories match the current filter.',
      clearFilterButton: 'Clear filter',
      ownerDefaultName: 'Me (Owner)',
      assistantLabel: 'Companion',
      voiceLabel: 'Voice',
      deleteSuccessStatus: 'Deleted QQ memory.',
      deleteNotFoundError: 'Memory was not found or already deleted.',
      countReadout: (total, visible, filtered) => (filtered ? `${visible} of ${total} shown` : `${total} saved`),
      scopeFilterLabel: (filter, count) => `${scopeFilterName(filter)} ${count}`,
      scopeTypeLabel,
      scopeTargetMeta: (displayName, scopeType) => {
        const typeText = scopeTypeLabel(scopeType)
        const trimmed = displayName.trim()
        if (!trimmed || trimmed === typeText || trimmed.endsWith(`(${typeText})`)) return trimmed || typeText
        return `${trimmed} (${typeText})`
      },
      extractOptionLabel: (displayName, scopeType) => {
        const typeText = scopeTypeLabel(scopeType)
        const trimmed = displayName.trim()
        if (!trimmed || trimmed === typeText || trimmed.endsWith(`(${typeText})`)) return trimmed || typeText
        return `${trimmed} (${typeText})`
      },
      extractSuccessStatus: count => `Extracted ${count} ${count === 1 ? 'memory' : 'memories'}.`,
      extractSkippedStatus: reasonText => `No new memories extracted: ${reasonText}`,
    }
  }
  const scopeTypeLabel = (scopeType: 'owner_main' | 'social_dm' | 'social_group'): string => (
    scopeType === 'owner_main' ? '主人' : scopeType === 'social_group' ? '群聊' : '好友私聊'
  )
  const scopeFilterName = (filter: QqMemoryScopeFilter): string => (
    filter === 'all' ? '全部' : filter === 'owner_main' ? '主人' : filter === 'social_group' ? '群聊' : '私聊'
  )
  return {
    cardTitle: 'QQ 聊天存下来的记忆与印象',
    searchLabel: '搜索记忆内容或对象',
    searchPlaceholder: '搜索记忆内容或对象',
    scopeFilterAria: '按来源筛选 QQ 记忆',
    extractScopeLabel: '提炼对象',
    extractButton: '从这段聊天提炼记忆',
    extractingButton: '正在提炼…',
    listAria: 'QQ 聊天记忆与印象列表',
    bridgedToCoreLabel: '已同步桌面记忆本',
    deleteButton: '删除',
    deletingButton: '删除中…',
    loadingNote: '正在读取 QQ 聊天记忆…',
    emptyTitle: '还没有存下 QQ 聊天记忆',
    emptyBody: '填好「你的 QQ 号」后，她和你聊出的重要内容会自动同步到桌面记忆本；也可以直接点上方「从这段聊天提炼记忆」。',
    emptyFilteredBody: '当前筛选条件下没有匹配的 QQ 记忆。',
    clearFilterButton: '清空筛选',
    ownerDefaultName: '我（主人）',
    assistantLabel: '搭子',
    voiceLabel: '语音',
    deleteSuccessStatus: '已删除这条 QQ 记忆。',
    deleteNotFoundError: '未找到对应记忆，可能已被删除。',
    countReadout: (total, visible, filtered) => (filtered ? `显示 ${visible} / 共 ${total} 条` : `共 ${total} 条`),
    scopeFilterLabel: (filter, count) => `${scopeFilterName(filter)} ${count}`,
    scopeTypeLabel,
    scopeTargetMeta: (displayName, scopeType) => {
      const typeText = scopeTypeLabel(scopeType)
      const trimmed = displayName.trim()
      if (!trimmed || trimmed === typeText || trimmed.endsWith(`（${typeText}）`)) return trimmed || typeText
      return `${trimmed}（${typeText}）`
    },
    extractOptionLabel: (displayName, scopeType) => {
      const typeText = scopeTypeLabel(scopeType)
      const trimmed = displayName.trim()
      if (!trimmed || trimmed === typeText || trimmed.endsWith(`（${typeText}）`)) return trimmed || typeText
      return `${trimmed}（${typeText}）`
    },
    extractSuccessStatus: count => `提炼了 ${count} 条记忆`,
    extractSkippedStatus: reasonText => `未提炼到新记忆：${reasonText}`,
  }
}
