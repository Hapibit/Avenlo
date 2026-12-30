/** Localized Chinese/English UI copy for cross-device growth auto-evolution controls and memory log headers. */

/** Chinese copy for Growth auto-evolution controls and memory evolution log section headers. */
export const growthEvoZh = {
  growthHubLastRun: '上次整理：{at}',
  growthHubLastRunNever: '尚未整理过印象',
  growthHubEvolvingBtn: '正在整理…',
  growthHubLogDividerHeading: '记忆整理日志',
  growthHubLogDividerHint: '记录记忆合并、更正与撤销变动',
  growthHubMaintenanceSummary: '高级维护',

  growthAutoSectionAria: '成长演化控制',
  growthAutoToggleLabel: '允许自动演化',
  growthAutoToggleHint: '跨电脑与 QQ 相处满指定轮数后，后台自动总结新的表达与习惯规律。',
  growthAutoEveryPrefix: '每聊',
  growthAutoEverySuffix: '轮自动评估一次（10–500）',
  growthAutoEveryInputAria: '自动演化间隔轮数（10 到 500）',
  growthAutoEveryInvalid: '请输入 10 到 500 之间的整数轮数。',
  growthAutoSaveBtn: '保存频率',
  growthAutoSaved: '已更新自动演化设置',
  growthAutoSaveFailed: '保存自动演化设置失败，请重试。',
  growthAutoUnavailableHint: '当前服务暂不支持调整自动演化频率',
  growthAutoProgressReadout: '当前 {turns} / {every} 轮',
  growthEvolveGlobalBtn: '立即整理印象',
  growthEvolveGlobalHint: '综合 QQ 与电脑端近期对话提炼印象与规律，无需先选中某个桌面窗口。',
  growthEvolveCurrentSessionHint: '仅基于当前打开的对话整理印象',
  growthOriginEvolved: '跨端相处演化',
  growthOriginManual: '手动添加',
  growthOriginLegacyPreset: '内置初始参考',
  growthListHeading: '已演化与自定义印象',
  growthEmptyFriendly: '还没有演化出成长印象——多在 QQ 或电脑聊几轮会自动总结，也可以点上方「立即整理印象」马上整理。',
  growthDisabledEmptyHint: '日常成长记录已关闭，开启右上角开关后可手动添加或跨端演化印象。',
  growthEvidenceCountBadge: '基于 {count} 条记忆证据',
  growthEvidenceGroundedBadge: '已核对',
} as const

/** Locale keys owned by {@link growthEvoZh} and {@link growthEvoEn}. */
export type GrowthEvoKey = keyof typeof growthEvoZh

/** English copy paired 1:1 with {@link growthEvoZh}. */
export const growthEvoEn: Readonly<Record<GrowthEvoKey, string>> = {
  growthHubLastRun: 'Last updated: {at}',
  growthHubLastRunNever: 'Not organized yet',
  growthHubEvolvingBtn: 'Refreshing…',
  growthHubLogDividerHeading: 'Memory log',
  growthHubLogDividerHint: 'Records memory merges, corrections, and undos',
  growthHubMaintenanceSummary: 'Advanced maintenance',

  growthAutoSectionAria: 'Growth evolution controls',
  growthAutoToggleLabel: 'Allow auto-evolution',
  growthAutoToggleHint: 'Automatically summarizes new interaction and expression patterns after the configured number of desktop & QQ turns.',
  growthAutoEveryPrefix: 'Every',
  growthAutoEverySuffix: 'turns (10-500)',
  growthAutoEveryInputAria: 'Auto-evolution turn interval (10 to 500)',
  growthAutoEveryInvalid: 'Enter a whole number between 10 and 500.',
  growthAutoSaveBtn: 'Save cadence',
  growthAutoSaved: 'Updated auto-evolution settings',
  growthAutoSaveFailed: 'Could not save auto-evolution settings. Try again.',
  growthAutoUnavailableHint: 'Auto-evolution cadence controls are not available in this host',
  growthAutoProgressReadout: '{turns} / {every} turns',
  growthEvolveGlobalBtn: 'Refresh impressions',
  growthEvolveGlobalHint: 'Summarizes recent QQ and desktop chats together without selecting a desktop conversation first.',
  growthEvolveCurrentSessionHint: 'Summarize impressions from the currently open conversation only',
  growthOriginEvolved: 'Evolved from chats',
  growthOriginManual: 'Added manually',
  growthOriginLegacyPreset: 'Built-in starter',
  growthListHeading: 'Evolved & custom impressions',
  growthEmptyFriendly: 'No growth impressions yet. Chat naturally on QQ or desktop to summarize automatically, or click "Refresh impressions" above.',
  growthDisabledEmptyHint: 'Daily growth recording is off. Turn on the switch above to add notes or run cross-device evolution.',
  growthEvidenceCountBadge: 'Based on {count} memory evidence(s)',
  growthEvidenceGroundedBadge: 'Grounded',
}
