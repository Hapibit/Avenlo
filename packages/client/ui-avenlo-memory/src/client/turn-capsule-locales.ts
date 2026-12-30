/** Localized copy for the inline `MemoryTurnCapsule` mounted in `conversation.composer.dock`. */

export const turnCapsuleZh = {
  turnCapsuleSummary: '新记住 {saved} · 已引用 {used}',
  turnCapsuleTitle: '本会话记忆动态',
  turnCapsuleSavedSection: '新记住（{count}）',
  turnCapsuleUsedSection: '已引用（{count}）',
  turnCapsuleEdit: '修改',
  turnCapsuleSaveEdit: '保存',
  turnCapsuleEditInputAria: '修改记忆内容',
  turnCapsuleEdited: '已修改',
  turnCapsuleRevert: '撤回',
  turnCapsuleForget: '忘掉',
  turnCapsuleReverted: '已撤回',
  turnCapsuleActionFailed: '操作失败，请重试',
  turnCapsuleReadOnlyHint: '该条摘录暂不支持直接修改或撤回',
  turnCapsuleNoSummaries: '暂无可展示的记忆摘要',
} as const

export type TurnCapsuleLocaleKey = keyof typeof turnCapsuleZh

export const turnCapsuleEn: Record<TurnCapsuleLocaleKey, string> = {
  turnCapsuleSummary: 'Saved {saved} · Used {used}',
  turnCapsuleTitle: 'Memory activity',
  turnCapsuleSavedSection: 'Saved ({count})',
  turnCapsuleUsedSection: 'Used ({count})',
  turnCapsuleEdit: 'Edit',
  turnCapsuleSaveEdit: 'Save',
  turnCapsuleEditInputAria: 'Edit memory text',
  turnCapsuleEdited: 'Updated',
  turnCapsuleRevert: 'Undo',
  turnCapsuleForget: 'Forget',
  turnCapsuleReverted: 'Reverted',
  turnCapsuleActionFailed: 'Action failed. Please try again.',
  turnCapsuleReadOnlyHint: 'This excerpt cannot be edited or reverted directly.',
  turnCapsuleNoSummaries: 'No visible memory summaries yet.',
}
