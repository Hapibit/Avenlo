import type { QqDeliveryTarget, QqGatewayStatus, QqTtsBackend } from './qq-contract.ts'

/** Supported UI languages for the QQ Companion workbench. */
export type QqLocale = 'zh' | 'en'

/** Locale-key error codes matching `verify-client-ui-i18n` `LOCALE_KEY` syntax. */
export type QqFieldErrorKey =
  | 'qq.err.ws_scheme'
  | 'qq.err.ws_invalid'
  | 'qq.err.bot_qq'
  | 'qq.err.owner_qq'
  | 'qq.err.speech_rate'

/** Structured notice state owned by `QqUiState` and formatted at render time via `locales.ts`. */
export type QqNoticeState =
  | { readonly kind: 'reloaded_baseline'; readonly revision: number }
  | { readonly kind: 'saved' }
  | { readonly kind: 'panic_locked' }
  | { readonly kind: 'audition_ready'; readonly durationMs: number }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'error'; readonly codeOrDetail: string }

/** Built-in sticker filter chips mapping canonical Host tag values (`''` = all) to localized labels. */
export const QQ_STICKER_TAG_CHIPS: ReadonlyArray<{
  readonly filterValue: string
  readonly zh: string
  readonly en: string
}> = [
  { filterValue: '', zh: '全部', en: 'All' },
  { filterValue: '开心', zh: '开心', en: 'Happy' },
  { filterValue: '卖萌', zh: '卖萌', en: 'Cute' },
  { filterValue: '生气', zh: '生气', en: 'Angry' },
  { filterValue: '委屈', zh: '委屈', en: 'Wronged' },
  { filterValue: '无语', zh: '无语', en: 'Speechless' },
  { filterValue: '嘲讽', zh: '嘲讽', en: 'Tease' },
  { filterValue: '疑惑', zh: '疑惑', en: 'Puzzled' },
  { filterValue: '早晚安', zh: '早晚安', en: 'Greeting' },
]

const ERROR_MESSAGES: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    'qq.err.ws_scheme': 'OneBot 地址需使用 ws:// 或 wss:// 协议',
    'qq.err.ws_invalid': 'OneBot WebSocket 地址格式无效',
    'qq.err.bot_qq': '机器人 QQ 号需为 5–18 位数字',
    'qq.err.owner_qq': '主人 QQ 号需为 5–18 位数字',
    'qq.err.speech_rate': '语速倍率需在 0.75–1.50 之间',
    'qq.err.plugin_disabled': '尚未启用 @deepseek-ai/dsh-avenlo-qq 宿主插件',
    'qq.err.host_rpc': '宿主请求失败',
    'qq.err.invalid_reply': '宿主返回格式无效',
    'qq.err.transport': '宿主通信异常',
    'qq.err.load_failed': '宿主快照读取失败',
  },
  en: {
    'qq.err.ws_scheme': 'OneBot endpoint must use ws:// or wss://',
    'qq.err.ws_invalid': 'Invalid OneBot WebSocket URL',
    'qq.err.bot_qq': 'Bot QQ ID must be 5–18 digits',
    'qq.err.owner_qq': 'Owner QQ ID must be 5–18 digits',
    'qq.err.speech_rate': 'Speech rate must be between 0.75 and 1.50',
    'qq.err.plugin_disabled': 'Host plugin @deepseek-ai/dsh-avenlo-qq is not enabled',
    'qq.err.host_rpc': 'Host RPC request failed',
    'qq.err.invalid_reply': 'Invalid response envelope from Host',
    'qq.err.transport': 'Host RPC transport failed',
    'qq.err.load_failed': 'Failed to load Host snapshot',
  },
}

/**
 * Infer `'zh'` or `'en'` from an already-translated sibling tab string (such as `t('lifeQqCompanion')`).
 * @param sampleCopy - Optional translated tab label passed down from `LifestylePanels`.
 * @returns Resolved `QqLocale`.
 */
export function resolveQqLocale(sampleCopy?: string): QqLocale {
  if (!sampleCopy) return 'zh'
  return /[\u3400-\u9fff]/u.test(sampleCopy) ? 'zh' : 'en'
}

/**
 * Translate a `qq.err.*` code or pass through a server-provided diagnostic string.
 * @param codeOrDetail - Error code key or Host error text.
 * @param locale - Active UI locale.
 * @returns Localized human-readable diagnostic message.
 */
export function translateQqErrorCode(codeOrDetail: string, locale: QqLocale): string {
  return ERROR_MESSAGES[locale][codeOrDetail] ?? codeOrDetail
}

/**
 * Format a structured `QqNoticeState` banner string for the active locale.
 * @param notice - Current reducer notice object or `null`.
 * @param locale - Active UI locale.
 * @returns Localized notice text or `null`.
 */
export function formatQqNotice(notice: QqNoticeState | null, locale: QqLocale): string | null {
  if (!notice) return null
  if (locale === 'en') {
    switch (notice.kind) {
      case 'reloaded_baseline': return `Synced Host baseline r${notice.revision} (your unsaved draft was preserved).`
      case 'saved': return 'Settings saved and synced with Host.'
      case 'panic_locked': return 'Panic Silent engaged: all outbound QQ messages and proactive pushes are locked.'
      case 'audition_ready': return `Voice audition ready (${notice.durationMs} ms).`
      case 'conflict': return 'Concurrent modification detected (revision conflict). Your draft is kept; reload Host baseline and retry.'
      case 'error': return translateQqErrorCode(notice.codeOrDetail, 'en')
    }
  }
  switch (notice.kind) {
    case 'reloaded_baseline': return `已同步宿主最新基线 r${notice.revision}（您的未保存草稿已保留）`
    case 'saved': return '已保存并同步宿主版本'
    case 'panic_locked': return '已触发紧急闭麦：所有 QQ 出站与主动触达已物理锁止'
    case 'audition_ready': return `试听音频就绪 (${notice.durationMs} ms)`
    case 'conflict': return '检测到并发修改（版本冲突），当前草稿已保留，可同步最新宿主基线后重试。'
    case 'error': return translateQqErrorCode(notice.codeOrDetail, 'zh')
  }
}

/** Typed localized copy seat consumed by `QqCompanionPane`. */
export interface QqTranslator {
  readonly phaseUnavailable: string
  readonly phaseDraft: string
  readonly phaseSaved: string
  readonly panicButton: string
  readonly reloadBaselineButton: string
  readonly navAria: string
  readonly tabGateway: string
  readonly unavailableCardTitle: string
  readonly unavailableCardSubtitle: string
  readonly unavailableFallbackNote: string
  readonly gatewayCardTitle: string
  readonly latchLockedTag: string
  readonly latchRoutingTag: string
  readonly deliveryGroupTitle: string
  readonly wsUrlField: string
  readonly botQqField: string
  readonly ownerQqField: string
  readonly oneBotTokenField: string
  readonly clearOneBotTokenCheck: string
  readonly surfEnableCheck: string
  readonly voiceCardTitle: string
  readonly voiceCardSubtitle: string
  readonly ttsEngineGroupTitle: string
  readonly voiceIdField: string
  readonly speechRateField: string
  readonly ttsApiKeyField: string
  readonly clearTtsApiKeyCheck: string
  readonly auditionButton: string
  readonly discardDraftButton: string
  readonly saveSettingsButton: string
  readonly stickersCardTitle: string
  readonly stickersCardSubtitle: string
  readonly emptyStickersNote: string
  readonly unnamedSticker: string
  readonly pinnedTag: string
  readonly unpinButton: string
  readonly pinButton: string
  readonly noRandomLockedButton: string
  readonly allowRandomButton: string
  readonly deleteButton: string
  readonly surfCardTitle: string
  readonly surfLockedTag: string
  readonly emptySurfNote: string
  readonly socialCardTitle: string
  readonly socialIsolatedTag: string
  readonly emptyPeersNote: string
  readonly clearScopeButton: string
  headerMetrics(status: QqGatewayStatus, revision: number, stickers: number, peers: number): string
  conflictBanner(revision: number): string
  tabStickers(count: number): string
  tabLedger(count: number): string
  deliveryChoice(target: QqDeliveryTarget): string
  ttsBackendChoice(backend: QqTtsBackend): string
  stickerChip(chip: { readonly zh: string; readonly en: string }): string
  stickerMeta(tags: readonly string[], sizeBytes: number, usageCount: number): string
  surfBudget(used: number, cap: number): string
  surfEntryTitle(platform: 'bilibili' | 'douyin', title: string): string
  peerHeader(displayName: string, maskedId: string): string
  peerMeta(scopeType: 'social_dm' | 'social_group', count: number, memo: string): string
}

/**
 * Create a complete localized copy seat (`zh` or `en`) for `QqCompanionPane`.
 * @param locale - Target UI locale.
 * @returns Typed `QqTranslator` copy dictionary and formatters.
 */
export function createQqTranslator(locale: QqLocale): QqTranslator {
  if (locale === 'en') {
    return {
      phaseUnavailable: 'Host Disconnected (unavailable)',
      phaseDraft: 'Unsaved Draft (draft)',
      phaseSaved: 'Synced with Host (saved)',
      panicButton: 'Panic Silent',
      reloadBaselineButton: 'Reload Host Baseline (Keep Draft)',
      navAria: 'QQ Companion Workbench',
      tabGateway: 'Embodiment & Voice',
      unavailableCardTitle: 'QQ Companion Host Not Ready',
      unavailableCardSubtitle: 'Enable @deepseek-ai/dsh-avenlo-qq and connect a NapCat / OneBot v11 gateway.',
      unavailableFallbackNote: 'Host service is currently unavailable (protected against blind overwrite).',
      gatewayCardTitle: 'Dual Embodiment & OneBot v11 Gateway',
      latchLockedTag: 'Panic Muted',
      latchRoutingTag: 'Desktop Pet ⇄ Mobile QQ',
      deliveryGroupTitle: 'Proactive Delivery Routing (AttentionArbiter Lease Dedup)',
      wsUrlField: 'OneBot WebSocket URL',
      botQqField: 'Bot QQ ID',
      ownerQqField: 'Verified Owner QQ ID (binds owner_main)',
      oneBotTokenField: 'OneBot Access Token (masked)',
      clearOneBotTokenCheck: 'Clear stored OneBot Access Token on save',
      surfEnableCheck: 'Enable idle Bilibili / Douyin surfing (L2/L3 idle only, read-only hard lock)',
      voiceCardTitle: 'Cloud Voice Queue & Pure-WASM SILK Audition',
      voiceCardSubtitle: '3-slot serial anti-stall queue + 24 kHz silk-wasm native QQ voice bars.',
      ttsEngineGroupTitle: 'TTS Synthesis Engine',
      voiceIdField: 'Voice ID / Cloned Speaker',
      speechRateField: 'Speech Rate (0.75–1.50)',
      ttsApiKeyField: 'Cloud TTS API Key (masked)',
      clearTtsApiKeyCheck: 'Clear stored Cloud TTS API Key on save',
      auditionButton: 'Audition Voice',
      discardDraftButton: 'Discard Draft',
      saveSettingsButton: 'Save Settings',
      stickersCardTitle: 'Sticker Vault',
      stickersCardSubtitle: '16 MiB unified cap · borderless sub_type=1 · manual pin eviction immunity',
      emptyStickersNote: 'No stickers match the current filter.',
      unnamedSticker: 'Untitled Sticker',
      pinnedTag: 'Pinned',
      unpinButton: 'Unpin',
      pinButton: 'Pin',
      noRandomLockedButton: 'No-Random (Locked)',
      allowRandomButton: 'Allow Random',
      deleteButton: 'Delete',
      surfCardTitle: 'Idle Video Surfing Diary',
      surfLockedTag: 'Read-Only Lock · simulated_surf',
      emptySurfNote: 'No Bilibili / Douyin idle surfing entries today.',
      socialCardTitle: 'Isolated Social Scopes (Groups & Non-Owner DMs)',
      socialIsolatedTag: 'Physically Isolated from Owner Memory',
      emptyPeersNote: 'No external group or social DM profiles recorded.',
      clearScopeButton: 'Clear Scope',
      headerMetrics: (status, rev, st, peers) => `Gateway: ${status} · r${rev} · Stickers ${st} · Isolated Scopes ${peers}`,
      conflictBanner: rev => `Host advanced to r${rev}; reloading baseline preserves your current draft.`,
      tabStickers: count => `Sticker Vault (${count})`,
      tabLedger: count => `Surfing & Isolated Scopes (${count})`,
      deliveryChoice: target =>
        (target === 'desktop_pet' ? 'Desktop Pet Bubble' : target === 'qq_owner_dm' ? 'Mobile QQ When AFK' : 'Global Mute'),
      ttsBackendChoice: b =>
        (b === 'edge-whale'
          ? 'Xiaoyi · Zero-Key'
          : b === 'breeze'
            ? 'Breeze · Fishy'
            : b === 'bailian'
              ? 'Bailian · CosyVoice 3.5'
              : 'Doubao · Seed-TTS 2.0'),
      stickerChip: chip => chip.en,
      stickerMeta: (tags, bytes, uses) => `${tags.join(' · ') || 'Untagged'} · ${(bytes / 1024).toFixed(1)} KB · Used ${uses}x`,
      surfBudget: (used, cap) => `Today's surf budget: ${used} / ${cap} tokens`,
      surfEntryTitle: (platform, title) => `[${platform === 'bilibili' ? 'Bilibili' : 'Douyin'}] ${title}`,
      peerHeader: (name, masked) => `${name} (${masked})`,
      peerMeta: (scopeType, count, memo) =>
        `${scopeType === 'social_group' ? 'Group Scope' : 'DM Scope'} · ${count} turns · ${memo || 'No summary'}`,
    }
  }
  return {
    phaseUnavailable: '未连接宿主 (unavailable)',
    phaseDraft: '未保存草稿 (draft)',
    phaseSaved: '已同步宿主 (saved)',
    panicButton: '紧急闭麦 Panic Silent',
    reloadBaselineButton: '刷新宿主基线（保留草稿）',
    navAria: 'QQ 分身工作台',
    tabGateway: '双端分身与语音',
    unavailableCardTitle: 'QQ 分身宿主未就绪',
    unavailableCardSubtitle: '请先在配置中启用 @deepseek-ai/dsh-avenlo-qq 并连接 NapCat / OneBot v11 网关。',
    unavailableFallbackNote: '宿主服务当前不可用（unavailable 状态受保护，禁止盲写覆盖）。',
    gatewayCardTitle: '双端分身与 OneBot v11 网关',
    latchLockedTag: '闭麦锁止中',
    latchRoutingTag: '在桌投桌宠 ⇄ 离座推 QQ',
    deliveryGroupTitle: '主动触达路由（AttentionArbiter 租约去重）',
    wsUrlField: 'OneBot WebSocket 地址',
    botQqField: '机器人 QQ 号',
    ownerQqField: '主人验证 QQ 号（绑定 owner_main）',
    oneBotTokenField: 'OneBot Access Token（掩码免回显）',
    clearOneBotTokenCheck: '保存时清除已存储的 OneBot Access Token',
    surfEnableCheck: '启用闲时 B 站 / 抖音电子养鱼（L2/L3 空闲触发，强制只看不评）',
    voiceCardTitle: '云端语音队列与纯 WASM SILK 试听',
    voiceCardSubtitle: '内置 3 路串行防堵队列 + 24kHz silk-wasm 直出 QQ 原生语音条。',
    ttsEngineGroupTitle: '语音合成引擎',
    voiceIdField: '音色 ID / 复刻音色',
    speechRateField: '语速倍率 (0.75–1.50)',
    ttsApiKeyField: '云端 TTS API Key（掩码保护）',
    clearTtsApiKeyCheck: '保存时清除已存储的云端 TTS API Key',
    auditionButton: '试听当前音色',
    discardDraftButton: '放弃草稿',
    saveSettingsButton: '保存设置',
    stickersCardTitle: '表情包金库',
    stickersCardSubtitle: '统一 16 MiB 上限 · 无白边 sub_type=1 出站 · 手动收藏免淘汰保护',
    emptyStickersNote: '当前筛选下暂无表情包记录。',
    unnamedSticker: '未命名表情',
    pinnedTag: '手动保护',
    unpinButton: '取消保护',
    pinButton: '设为保护',
    noRandomLockedButton: '不随机 (已锁)',
    allowRandomButton: '允许随机',
    deleteButton: '删除',
    surfCardTitle: '电子养鱼冲浪日记',
    surfLockedTag: '只看不评硬锁 · simulated_surf',
    emptySurfNote: '今日暂无 B 站 / 抖音闲时冲浪记录。',
    socialCardTitle: '社交隔离档案（群聊 & 陌生私聊）',
    socialIsolatedTag: '与主人私密记忆物理隔离',
    emptyPeersNote: '暂无外部群聊或社交私聊隔离档案。',
    clearScopeButton: '清空此隔离域',
    headerMetrics: (status, rev, st, peers) => `网关：${status} · 版本 r${rev} · 表情包 ${st} · 隔离档案 ${peers}`,
    conflictBanner: rev => `宿主已推进至版本 r${rev}，刷新基线不会覆盖您已填写的草稿。`,
    tabStickers: count => `表情包金库 (${count})`,
    tabLedger: count => `冲浪与隔离档案 (${count})`,
    deliveryChoice: target =>
      (target === 'desktop_pet' ? '在桌投桌宠气泡' : target === 'qq_owner_dm' ? '离座推手机 QQ' : '全端闭麦静默'),
    ttsBackendChoice: b =>
      (b === 'edge-whale'
        ? '晓伊 · 免Key'
        : b === 'breeze'
          ? 'Breeze · 大肥鱼'
          : b === 'bailian'
            ? '百炼 · CosyVoice 3.5'
            : '豆包 · Seed-TTS 2.0'),
    stickerChip: chip => chip.zh,
    stickerMeta: (tags, bytes, uses) => `${tags.join(' · ') || '无标签'} · ${(bytes / 1024).toFixed(1)} KB · 使用 ${uses} 次`,
    surfBudget: (used, cap) => `今日冲浪预算：${used} / ${cap} tokens`,
    surfEntryTitle: (platform, title) => `[${platform === 'bilibili' ? 'B站' : '抖音'}] ${title}`,
    peerHeader: (name, masked) => `${name} (${masked})`,
    peerMeta: (scopeType, count, memo) =>
      `${scopeType === 'social_group' ? '群聊隔离域' : '私聊隔离域'} · 互动 ${count} 次 · ${memo || '无摘要'}`,
  }
}
