import type { QqContactTrustStatus, QqGroupReplyMode } from '../qq-contract.ts'
import { translateQqErrorCode, type QqLocale } from './errors.ts'

/** Typed localized copy seat consumed by `QqChatPanel`. */
export interface QqChatCopy {
  readonly tabChat: string
  readonly cardTitle: string
  readonly cardSubtitle: string
  readonly syncButton: string
  readonly syncingButton: string
  readonly refreshButton: string
  readonly refreshingButton: string
  readonly testPushButton: string
  readonly testPushingButton: string
  readonly searchLabel: string
  readonly searchPlaceholder: string
  readonly contactsListAria: string
  readonly messagesListAria: string
  readonly messagesRegionLabel: string
  readonly targetPrivate: string
  readonly targetGroup: string
  readonly ownerMarker: string
  readonly trustKnown: string
  readonly trustAllowlisted: string
  readonly trustBlocked: string
  readonly selfSenderFallback: string
  readonly peerSenderFallback: string
  readonly quotePrefix: string
  readonly composerLabel: string
  readonly composerPlaceholder: string
  readonly sendButton: string
  readonly sendingButton: string
  readonly gatewayDisconnectedBanner: string
  readonly disconnectedGuideBody: string
  readonly connectQqButton: string
  readonly blockedContactHint: string
  readonly emptyNotConnectedTitle: string
  readonly emptyNotConnectedBody: string
  readonly emptyNoConversationsTitle: string
  readonly emptyNoConversationsBody: string
  readonly emptySearchBody: string
  readonly clearSearchButton: string
  readonly emptySelectConversation: string
  readonly emptyMessagesNote: string
  readonly loadingConversations: string
  readonly loadingMessages: string
  readonly noPreviewMessage: string
  syncedSummary(friendsCount: number, groupsCount: number): string
  conversationCount(count: number): string
  messageCountMeta(count: number): string
  trustSelectAria(displayName: string): string
  trustLabel(status: QqContactTrustStatus): string
  testPushDelivered(targetQq: string, clockText: string): string
  testPushSkipped(reasonText: string, clockText: string): string
  sendSuccessStatus(displayName: string): string
  syncSuccessStatus(friendsCount: number, groupsCount: number): string
  trustUpdatedStatus(displayName: string, trustLabel: string): string
}

/** Typed localized copy seat consumed by `QqBehaviorSection`. */
export interface QqBehaviorCopy {
  readonly sectionTitle: string
  readonly sectionSubtitle: string
  readonly autoReplyCheck: string
  readonly allowStrangerPrivateCheck: string
  readonly groupReplyModeLabel: string
  readonly groupReplyModeHint: string
  readonly entertainmentHeading: string
  readonly pokeBackCheck: string
  readonly biliShareToOwnerCheck: string
  readonly bubbleHumanizeCheck: string
  groupReplyModeChoice(mode: QqGroupReplyMode): string
}

const PUSH_REASON_MAP: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    delivered: '已发送',
    ok: '已发送',
    sent: '已发送',
    gateway_disconnected: 'QQ 尚未连接，请先扫码登录',
    not_connected: 'QQ 尚未连接，请先扫码登录',
    owner_qq_missing: '还没有填写你的 QQ 号，请先在「连接与设置」中填写并保存',
    missing_owner_qq: '还没有填写你的 QQ 号，请先在「连接与设置」中填写并保存',
    missing_verified_owner: '还没有填写你的 QQ 号，请先在「连接与设置」中填写并保存',
    silent_latch_active: '当前处于免打扰状态，已跳过推送',
    silent_mode: '当前处于免打扰状态，已跳过推送',
    rate_limited: '发送过于频繁，请稍后再试',
    blocked: '目标已被屏蔽，已跳过发送',
    unavailable: 'QQ 分身服务暂不可用',
  },
  en: {
    delivered: 'Delivered',
    ok: 'Delivered',
    sent: 'Delivered',
    gateway_disconnected: 'QQ is not connected yet; scan QR to sign in first',
    not_connected: 'QQ is not connected yet; scan QR to sign in first',
    owner_qq_missing: 'Your QQ number is not set; add and save it in Connection & Settings first',
    missing_owner_qq: 'Your QQ number is not set; add and save it in Connection & Settings first',
    missing_verified_owner: 'Your QQ number is not set; add and save it in Connection & Settings first',
    silent_latch_active: 'Do Not Disturb is active, so the test nudge was skipped',
    silent_mode: 'Do Not Disturb is active, so the test nudge was skipped',
    rate_limited: 'Rate limited; please wait a moment and try again',
    blocked: 'Recipient is blocked, so sending was skipped',
    unavailable: 'QQ companion service is currently unavailable',
  },
}

/**
 * Format an epoch millisecond timestamp into a concise tabular clock label (`HH:MM` today or `MM-DD HH:MM`).
 * @param timestampMs - Unix epoch timestamp in milliseconds.
 * @param nowMs - Optional reference timestamp in milliseconds.
 * @returns Compact clock text, or empty string when timestamp is non-positive.
 */
export function formatQqChatTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const target = new Date(timestampMs)
  const now = new Date(nowMs)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  const sameDay = target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate()
  if (sameDay) return `${hh}:${mm}`
  const mo = String(target.getMonth() + 1).padStart(2, '0')
  const dy = String(target.getDate()).padStart(2, '0')
  return `${mo}-${dy} ${hh}:${mm}`
}

const SEND_FAILED_OPAQUE_PATTERNS: readonly RegExp[] = [
  /socket|timeout|timed?\s*out|econn|enotfound|eai_again/iu,
  /err_invalid_url|deepseek\s+messages|fetch\s+failed|transport\s+failed|network\s+error|onebot/iu,
]

/**
 * Translate a `pushTestNudge` receipt reason string cleanly into the active UI locale.
 * @param reason - Raw receipt reason code or message.
 * @param locale - Active UI locale.
 * @returns Human-readable localized reason text.
 */
export function translateTestPushReason(reason: string, locale: QqLocale): string {
  const clean = reason.trim()
  if (!clean) return PUSH_REASON_MAP[locale].unavailable ?? ''
  const direct = PUSH_REASON_MAP[locale][clean] ?? PUSH_REASON_MAP[locale][clean.toLowerCase()]
  if (direct !== undefined) return direct
  const sendFailedMatch = /^send_failed:(.*)$/iu.exec(clean)
  if (sendFailedMatch) {
    const detail = (sendFailedMatch[1] ?? '').trim()
    const fallback = locale === 'en'
      ? 'Failed to send test nudge; check QQ connection and retry'
      : '测试消息发送失败，请确认 QQ 连接正常后重试'
    if (!detail) return fallback
    if (SEND_FAILED_OPAQUE_PATTERNS.some(re => re.test(detail))) {
      return fallback
    }
    const mappedDetail = translateQqErrorCode(detail, locale)
    if (mappedDetail === detail && !/[\u3400-\u9fff]/u.test(detail)) {
      return fallback
    }
    return locale === 'en' ? `Send failed: ${mappedDetail}` : `发送失败：${mappedDetail}`
  }
  return translateQqErrorCode(clean, locale)
}

/**
 * Create a localized copy dictionary for `QqChatPanel`.
 * @param locale - Active UI locale (`'zh'` or `'en'`).
 * @returns Typed `QqChatCopy` dictionary.
 */
export function createQqChatTranslator(locale: QqLocale): QqChatCopy {
  if (locale === 'en') {
    const trustLabel = (status: QqContactTrustStatus): string => (
      status === 'allowlisted' ? 'Allowlisted' : status === 'blocked' ? 'Blocked' : 'Known'
    )
    return {
      tabChat: 'Chats & Contacts',
      cardTitle: 'Chats & Contacts',
      cardSubtitle: 'Sync friends and groups, manage reply trust, view recent threads, and send direct QQ messages.',
      syncButton: 'Sync Friends & Groups',
      syncingButton: 'Syncing…',
      refreshButton: 'Refresh',
      refreshingButton: 'Refreshing…',
      testPushButton: 'Test Nudge to Owner',
      testPushingButton: 'Sending…',
      searchLabel: 'Filter contacts and groups',
      searchPlaceholder: 'Search name, group, or ID…',
      contactsListAria: 'QQ contacts and groups',
      messagesListAria: 'Conversation messages',
      messagesRegionLabel: 'Selected conversation',
      targetPrivate: 'Direct',
      targetGroup: 'Group',
      ownerMarker: 'Owner',
      trustKnown: 'Known',
      trustAllowlisted: 'Allowlisted',
      trustBlocked: 'Blocked',
      selfSenderFallback: 'Avenlo',
      peerSenderFallback: 'Peer',
      quotePrefix: 'Reply to:',
      composerLabel: 'Direct QQ message',
      composerPlaceholder: 'Type a message to send via QQ…',
      sendButton: 'Send',
      sendingButton: 'Sending…',
      gatewayDisconnectedBanner: 'QQ is not connected yet. Sign in under Connection & Settings to sync or send messages.',
      disconnectedGuideBody: 'Scan to sign in with QQ to sync friends and groups, view recent threads, and send direct messages.',
      connectQqButton: 'Connect QQ',
      blockedContactHint: 'This contact is blocked from automatic replies and pokes.',
      emptyNotConnectedTitle: 'QQ is not signed in yet',
      emptyNotConnectedBody: 'Sign in with QR in Connection & Settings, then click Sync Friends & Groups to load contacts.',
      emptyNoConversationsTitle: 'No contacts or chats yet',
      emptyNoConversationsBody: 'Click Sync Friends & Groups above to fetch your QQ friend and group roster.',
      emptySearchBody: 'No matching contacts or groups.',
      clearSearchButton: 'Clear filter',
      emptySelectConversation: 'Select a contact or group on the left to view recent messages.',
      emptyMessagesNote: 'No recorded messages in this chat yet. Send one below to start.',
      loadingConversations: 'Loading conversations…',
      loadingMessages: 'Loading messages…',
      noPreviewMessage: 'No messages yet',
      syncedSummary: (friendsCount, groupsCount) => `${friendsCount} friends · ${groupsCount} groups`,
      conversationCount: count => `${count} chats`,
      messageCountMeta: count => `${count} msgs`,
      trustSelectAria: displayName => `Trust status for ${displayName}`,
      trustLabel,
      testPushDelivered: (targetQq, clockText) =>
        (targetQq
          ? `Sent test nudge to owner (${targetQq})${clockText ? ` · ${clockText}` : ''}`
          : `Sent test nudge to owner${clockText ? ` · ${clockText}` : ''}`),
      testPushSkipped: (reasonText, clockText) =>
        `Not delivered: ${reasonText}${clockText ? ` · ${clockText}` : ''}`,
      sendSuccessStatus: displayName => `Message sent to ${displayName}.`,
      syncSuccessStatus: (friendsCount, groupsCount) =>
        `Synced ${friendsCount} friends and ${groupsCount} groups.`,
      trustUpdatedStatus: (displayName, label) => `Set ${displayName} to ${label}.`,
    }
  }
  const trustLabel = (status: QqContactTrustStatus): string => (
    status === 'allowlisted' ? '白名单' : status === 'blocked' ? '已屏蔽' : '普通'
  )
  return {
    tabChat: '聊天与联系',
    cardTitle: '聊天与联系',
    cardSubtitle: '同步 QQ 好友与群聊、设置信任权限、查看近期聊天记录，并可直接发消息或测试推送。',
    syncButton: '同步好友与群',
    syncingButton: '同步中…',
    refreshButton: '刷新',
    refreshingButton: '刷新中…',
    testPushButton: '测试发一句给主人',
    testPushingButton: '发送中…',
    searchLabel: '筛选好友或群聊',
    searchPlaceholder: '搜索昵称、群名或号码…',
    contactsListAria: 'QQ 好友与群聊列表',
    messagesListAria: '聊天记录',
    messagesRegionLabel: '当前对话',
    targetPrivate: '私聊',
    targetGroup: '群聊',
    ownerMarker: '主人',
    trustKnown: '普通',
    trustAllowlisted: '白名单',
    trustBlocked: '已屏蔽',
    selfSenderFallback: 'Avenlo',
    peerSenderFallback: '对方',
    quotePrefix: '引用：',
    composerLabel: '输入要发送的 QQ 消息',
    composerPlaceholder: '输入消息内容，回车直接发送到 QQ…',
    sendButton: '发送',
    sendingButton: '发送中…',
    gatewayDisconnectedBanner: 'QQ 尚未连接，请先在「连接与设置」中扫码登录后再同步或发送消息。',
    disconnectedGuideBody: '完成 QQ 扫码登录后，即可在此同步好友与群聊、查看消息记录并直接发送。',
    connectQqButton: '前往连接 QQ',
    blockedContactHint: '已屏蔽该联系人或群聊的自动回复与戳一戳。',
    emptyNotConnectedTitle: '尚未登录 QQ',
    emptyNotConnectedBody: '请先在「连接与设置」完成手机扫码登录，再点击「同步好友与群」获取联系人。',
    emptyNoConversationsTitle: '还没有好友或聊天记录',
    emptyNoConversationsBody: '点击上方「同步好友与群」拉取好友与群列表，或等待新消息到达。',
    emptySearchBody: '没有找到匹配的好友或群聊。',
    clearSearchButton: '清空筛选',
    emptySelectConversation: '在左侧选择一个好友或群聊即可查看聊天记录并直接发消息。',
    emptyMessagesNote: '暂无聊天记录，可以直接在下方发一句试试。',
    loadingConversations: '正在加载会话列表…',
    loadingMessages: '正在加载聊天记录…',
    noPreviewMessage: '暂无消息',
    syncedSummary: (friendsCount, groupsCount) => `${friendsCount} 好友 · ${groupsCount} 群聊`,
    conversationCount: count => `共 ${count} 个会话`,
    messageCountMeta: count => `${count} 条`,
    trustSelectAria: displayName => `${displayName} 的信任状态`,
    trustLabel,
    testPushDelivered: (targetQq, clockText) =>
      (targetQq
        ? `已发给主人（${targetQq}）${clockText ? ` · ${clockText}` : ''}`
        : `已发给主人${clockText ? ` · ${clockText}` : ''}`),
    testPushSkipped: (reasonText, clockText) =>
      `未发送：${reasonText}${clockText ? ` · ${clockText}` : ''}`,
    sendSuccessStatus: displayName => `已发送消息给 ${displayName}`,
    syncSuccessStatus: (friendsCount, groupsCount) =>
      `已同步 ${friendsCount} 位好友 · ${groupsCount} 个群聊`,
    trustUpdatedStatus: (displayName, label) => `已将「${displayName}」设为${label}`,
  }
}

/**
 * Create a localized copy dictionary for `QqBehaviorSection`.
 * @param locale - Active UI locale (`'zh'` or `'en'`).
 * @returns Typed `QqBehaviorCopy` dictionary.
 */
export function createQqBehaviorTranslator(locale: QqLocale): QqBehaviorCopy {
  if (locale === 'en') {
    return {
      sectionTitle: 'Auto-Reply & Interactions',
      sectionSubtitle: 'Control automatic QQ replies, group chime-in behavior, and playful companion features.',
      autoReplyCheck: 'Enable automatic QQ replies',
      allowStrangerPrivateCheck: 'Allow automatic replies to non-allowlisted direct messages',
      groupReplyModeLabel: 'Group chat reply mode',
      groupReplyModeHint: 'Choose whether she responds only when mentioned, chimes in naturally, or answers every group message.',
      entertainmentHeading: 'Playful Interactions',
      pokeBackCheck: 'Poke back when poked in QQ',
      biliShareToOwnerCheck: 'Share interesting Bilibili finds to your QQ',
      bubbleHumanizeCheck: 'Split replies into natural paced bubbles',
      groupReplyModeChoice: mode => (
        mode === 'mention' ? 'Mentions only' : mode === 'all' ? 'Reply to all' : 'Smart chime-in'
      ),
    }
  }
  return {
    sectionTitle: '自动回复与互动',
    sectionSubtitle: '控制 QQ 自动回复范围、群聊插话频率以及日常趣味互动。',
    autoReplyCheck: '开启自动回复',
    allowStrangerPrivateCheck: '允许陌生人私聊自动回复',
    groupReplyModeLabel: '群聊回复方式',
    groupReplyModeHint: '可选择只在被 @ 时回复、按语境自然插话，或回复每条群消息。',
    entertainmentHeading: '互动与娱乐',
    pokeBackCheck: '被戳回戳（戳一戳）',
    biliShareToOwnerCheck: 'B 站逛到好视频发给主人',
    bubbleHumanizeCheck: '拟人分段打字节奏',
    groupReplyModeChoice: mode => (
      mode === 'mention' ? '仅被 @ 时' : mode === 'all' ? '全部回复' : '智能插话'
    ),
  }
}
