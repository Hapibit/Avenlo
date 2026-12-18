/** `plan` namespace dictionaries (the composer plan chip's copy). */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'chip.label': '计划',
  'preview.title': '计划',
  'preview.document': '计划 · Markdown',
  'preview.action': '打开',
  'preview.open': '在侧边栏打开计划',
  'preview.full': '查看全文',
  'preview.openNamed': '打开计划：{title}',
  'preview.loading': '正在读取计划…',
  'preview.failed': '无法读取计划',
  'preview.invalidAddress': '计划地址无效',
  'preview.historyUnavailable': '无法读取会话历史',
  'preview.notFound': '未找到这份计划',
  'preview.unavailable': '计划预览不可用',
  'preview.expired': '临时计划预览已失效，请从仍在等待审批的卡片重新打开。',
  'chip.on.aria': '计划模式已开启，按下关闭',
  'chip.on.title': '计划模式已开启 — 点击关闭（/plan off）',
  'chip.inherited.aria': '继承自父会话的计划只读限制生效中',
  'chip.inherited.title': '当前继承自父会话的计划模式只读限制，请在父会话中关闭（/plan off）',
  'chip.exitFailed': '退出计划模式失败',
  'preview.feedback.placeholder': '补充修改意见并回传给当前会话…',
  'preview.feedback.aria': '计划修改意见',
  'preview.feedback.send': '回传意见',
  'preview.feedback.sending': '回传中…',
  'preview.feedback.sent': '修改意见已回传给当前会话',
  'preview.feedback.failed': '回传修改意见失败',
  'preview.feedback.prompt': '针对计划《{title}》补充修改意见：{feedback}',
} satisfies Record<string, string>

/** The plan namespace key union. */
export type PlanKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'chip.label': 'Plan',
  'preview.title': 'Plan',
  'preview.document': 'Plan · Markdown',
  'preview.action': 'Open',
  'preview.open': 'Open plan in sidebar',
  'preview.full': 'View full plan',
  'preview.openNamed': 'Open plan: {title}',
  'preview.loading': 'Loading plan…',
  'preview.failed': 'Could not load plan',
  'preview.invalidAddress': 'Invalid plan address',
  'preview.historyUnavailable': 'Session history is unavailable',
  'preview.notFound': 'This plan was not found',
  'preview.unavailable': 'Plan preview is unavailable',
  'preview.expired': 'This temporary plan preview has expired. Reopen it from the pending review card.',
  'chip.on.aria': 'Plan mode on, press to turn off',
  'chip.on.title': 'Plan mode on — click to turn off (/plan off)',
  'chip.inherited.aria': 'Inherited read-only plan mode from parent session',
  'chip.inherited.title': 'Inherited read-only plan mode from parent session — turn off in the parent session (/plan off)',
  'chip.exitFailed': 'Failed to exit plan mode',
  'preview.feedback.placeholder': 'Add revision notes to send back to the conversation…',
  'preview.feedback.aria': 'Plan revision notes',
  'preview.feedback.send': 'Send notes',
  'preview.feedback.sending': 'Sending…',
  'preview.feedback.sent': 'Revision notes sent to conversation',
  'preview.feedback.failed': 'Failed to send revision notes',
  'preview.feedback.prompt': 'Revision notes for plan "{title}": {feedback}',
} satisfies Record<PlanKey, string>
