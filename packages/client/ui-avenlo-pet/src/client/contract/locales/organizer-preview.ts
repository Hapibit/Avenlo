/** Symmetric zh/en copy for the R1 reversible file organizer preview & apply card. */

export const organizerPreviewZh = {
  organizerPreviewR1Title: '确认后再整理（随时可撤回）',
  organizerPreviewR1Badge: '随时可撤回',
  organizerPreviewGroupCount: '{count} 项',
  organizerPreviewConflictBadge: '同名避让',
  organizerPreviewConflictCount: '，含 {count} 处同名避让',
  organizerPreviewApply: '确认整理（{count}）',
  organizerPreviewApplying: '正在整理…',
  organizerPreviewCancel: '取消',
  organizerPreviewUndoAll: '一键撤销',
  organizerPreviewUndoing: '正在撤销…',
  organizerPreviewAppliedStatus: '已整理 {moved} 个文件（跳过或失败 {failed} 个），随时可一键放回原处',
  organizerPreviewUndoneStatus: '已将 {undone} 个文件放回原位置（失败 {failed} 个）',
  organizerPreviewApplyFailed: '执行文件整理失败',
  organizerPreviewFailedListTitle: '部分文件整理失败明细',
  organizerPreviewUndoFailed: '一键撤销整理失败',
  organizerPreviewSkippedGroup: '已自动跳过的文件',
} as const

export const organizerPreviewEn: Record<keyof typeof organizerPreviewZh, string> = {
  organizerPreviewR1Title: 'Preview before apply (R1 exact undo)',
  organizerPreviewR1Badge: 'R1 Exact Undo',
  organizerPreviewGroupCount: '{count} files',
  organizerPreviewConflictBadge: 'Collision avoided',
  organizerPreviewConflictCount: ', {count} collision(s) resolved',
  organizerPreviewApply: 'Confirm apply ({count})',
  organizerPreviewApplying: 'Applying…',
  organizerPreviewCancel: 'Cancel',
  organizerPreviewUndoAll: 'Undo applied',
  organizerPreviewUndoing: 'Undoing…',
  organizerPreviewAppliedStatus: 'Organized {moved} file(s) ({failed} skipped/failed) with R1 exact undo available',
  organizerPreviewUndoneStatus: 'Restored {undone} file(s) to original paths ({failed} failed)',
  organizerPreviewApplyFailed: 'Could not organize files',
  organizerPreviewFailedListTitle: 'Partial organization failure details',
  organizerPreviewUndoFailed: 'Could not undo organized files',
  organizerPreviewSkippedGroup: 'Skipped by policy or rules',
}
