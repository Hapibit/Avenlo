/**
 * Localized copy for Avenlo Graph chat `tool.call.toolview` cards.
 * Lives under `locales/` so i18n gates recognize it as a dictionary owner while keeping `locales.ts` compact.
 */

/** Simplified Chinese copy for the four `avenlo_graph_*` chat tool cards. */
export const graphToolviewZh = {
  toolStatusPreparing: '准备中',
  toolStatusRunning: '执行中',
  toolStatusDone: '已完成',
  toolStatusError: '失败',
  toolStatusStopped: '已中断',
  toolInspectLabel: '检查',
  toolOpenFile: '打开文件',
  toolFieldPath: '文件',
  toolFieldGraphName: '图名称',
  toolFieldGraphType: '类型',
  toolFieldCounts: '结构',
  toolFieldParentLink: '父图关联',
  toolFieldSummaryMode: '读取模式',
  toolFieldNode: '目标节点',
  toolFieldNodeKind: '节点类型',
  toolFieldChanges: '变更明细',
  toolFieldResultTotals: '更新后',
  toolFieldPrunedEdges: '清理关联边',
  toolModeSummaryIndex: '结构索引',
  toolModeFull: '完整图谱',
  toolTruncatedHint: '图文件较大，已加载结构索引',
  toolErrorFallback: '图工具执行失败',
  toolStoppedHint: '操作已中断',
  toolReadTitle: '读取图谱',
  toolReadReading: '正在读取图文件…',
  toolReadCounts: '{nodes} 节点 · {edges} 连线',
  toolReadCountsWithFrames: '{nodes} 节点 · {edges} 连线 · {frames} 区域',
  toolWriteTitle: '写入图谱',
  toolWriteWriting: '正在写入图文件…',
  toolWriteSummary: '写入 {nodes} 节点 · {edges} 连线',
  toolWriteLinkedTag: '关联父图',
  toolWriteParentDetail: '{parent} → {nodeId}',
  toolPatchTitle: '更新图谱',
  toolPatchPatching: '正在应用图补丁…',
  toolPatchAddNodes: '+{count} 节点',
  toolPatchUpdateNodes: '~{count} 更新',
  toolPatchRemoveNodes: '-{count} 节点',
  toolPatchAddEdges: '+{count} 连线',
  toolPatchRemoveEdges: '-{count} 连线',
  toolPatchSetMeta: '~{count} 元数据',
  toolPatchOpsCount: '{count} 步补丁',
  toolPatchTotals: '共 {nodes} 节点 · {edges} 连线',
  toolPatchPruned: '清理 {count} 条关联边',
  toolMaterialTitle: '读取节点资料',
  toolMaterialReading: '正在读取节点资料…',
  toolMaterialSourcesCount: '{count} 条来源',
  toolMaterialAttachment: '附件',
  toolMaterialFallbackSource: '引用来源',
  toolMaterialBinaryNote: '二进制附件（{size}）',
  toolMaterialMissing: '未找到',
  toolMaterialUnavailable: '不可用',
  toolMaterialTruncated: '已截断',
  toolMaterialMoreSources: '仅展示前部分来源摘录',
} as const

/** Keys supported by the `avenlo_graph_*` tool-card locale dictionary. */
export type GraphToolviewKey = keyof typeof graphToolviewZh

/** English copy for the four `avenlo_graph_*` chat tool cards. */
export const graphToolviewEn: Record<GraphToolviewKey, string> = {
  toolStatusPreparing: 'Preparing',
  toolStatusRunning: 'Running',
  toolStatusDone: 'Done',
  toolStatusError: 'Failed',
  toolStatusStopped: 'Stopped',
  toolInspectLabel: 'Inspect',
  toolOpenFile: 'Open file',
  toolFieldPath: 'File',
  toolFieldGraphName: 'Title',
  toolFieldGraphType: 'Type',
  toolFieldCounts: 'Structure',
  toolFieldParentLink: 'Parent link',
  toolFieldSummaryMode: 'Mode',
  toolFieldNode: 'Node',
  toolFieldNodeKind: 'Kind',
  toolFieldChanges: 'Changes',
  toolFieldResultTotals: 'Totals',
  toolFieldPrunedEdges: 'Pruned edges',
  toolModeSummaryIndex: 'Summary index',
  toolModeFull: 'Full graph',
  toolTruncatedHint: 'Large graph; loaded structural index',
  toolErrorFallback: 'Graph tool failed',
  toolStoppedHint: 'Operation interrupted',
  toolReadTitle: 'Read graph',
  toolReadReading: 'Reading graph file…',
  toolReadCounts: '{nodes} nodes · {edges} edges',
  toolReadCountsWithFrames: '{nodes} nodes · {edges} edges · {frames} frames',
  toolWriteTitle: 'Write graph',
  toolWriteWriting: 'Writing graph file…',
  toolWriteSummary: 'Wrote {nodes} nodes · {edges} edges',
  toolWriteLinkedTag: 'Linked subgraph',
  toolWriteParentDetail: '{parent} → {nodeId}',
  toolPatchTitle: 'Patch graph',
  toolPatchPatching: 'Applying graph patch…',
  toolPatchAddNodes: '+{count} nodes',
  toolPatchUpdateNodes: '~{count} updated',
  toolPatchRemoveNodes: '-{count} nodes',
  toolPatchAddEdges: '+{count} edges',
  toolPatchRemoveEdges: '-{count} edges',
  toolPatchSetMeta: '~{count} meta',
  toolPatchOpsCount: '{count} ops',
  toolPatchTotals: '{nodes} nodes · {edges} edges',
  toolPatchPruned: '{count} pruned edges',
  toolMaterialTitle: 'Read node material',
  toolMaterialReading: 'Reading node material…',
  toolMaterialSourcesCount: '{count} sources',
  toolMaterialAttachment: 'Attachment',
  toolMaterialFallbackSource: 'Source',
  toolMaterialBinaryNote: 'Binary attachment ({size})',
  toolMaterialMissing: 'Missing',
  toolMaterialUnavailable: 'Unavailable',
  toolMaterialTruncated: 'Truncated',
  toolMaterialMoreSources: 'Showing partial source excerpts',
}

/** Simplified Chinese copy for FSRS study mastery indicators and active-recall actions. */
export const graphStudyMasteryZh = {
  studyMasterySection: '学习掌握',
  studyMasteryError: '错因',
  studyMasteryReview: '待复习',
  studyMasteryConsolidating: '巩固中',
  studyMasterySolid: '稳固',
  studyMasteryAria: '{status}，记忆留存率 {pct}%',
  studyMasteryAriaWithError: '{status}（{errorTag}），记忆留存率 {pct}%',
  studyMasteryAriaNoPct: '{status}',
  studyMasteryAriaErrorNoPct: '{status}（{errorTag}）',
  studyFieldMastery: '掌握度',
  studyFieldRetrievability: '记忆留存率',
  studyFieldNextReview: '下次复习',
  studyFieldErrorTag: '错因标签',
  studyMasteryLevelWeak: '待巩固',
  studyMasteryLevelLearning: '学习中',
  studyMasteryLevelReviewing: '巩固中',
  studyMasteryLevelMastered: '已掌握',
  studyMasteryLevelResolved: '已解决',
  studyMasteryLevelActive: '学习中',
  studyOpenDirectSource: '直达原文',
  studyQuizNode: '抽查此节点',
  studyVariantPractice: '出变式题',
  studyPromptDrafted: '已将伴学提问填入会话输入框',
  studyPromptSummaryPart: '（摘要：{summary}）',
  studyPromptErrorPart: '，重点针对易错点「{errorTag}」',
  studyPromptSourcePart: '，参考来源：{source}',
  promptQuizNode: '请针对知识节点「{label}」{summaryPart}{errorPart}{sourcePart}对我进行一次简短的主动回忆抽查：先提出 1–2 个直击核心的问题，等我作答后再点评。',
  promptVariantPractice: '请围绕知识节点「{label}」{summaryPart}{errorPart}{sourcePart}出一道变式练习题；如适合动手验证，请生成一个可调节参数的小型交互演示让我作答。',
} as const

/** Keys supported by the graph study-mastery locale dictionary. */
export type GraphStudyMasteryKey = keyof typeof graphStudyMasteryZh

/** English copy for FSRS study mastery indicators and active-recall actions. */
export const graphStudyMasteryEn: Record<GraphStudyMasteryKey, string> = {
  studyMasterySection: 'Study mastery',
  studyMasteryError: 'Error',
  studyMasteryReview: 'Review',
  studyMasteryConsolidating: 'Consolidating',
  studyMasterySolid: 'Solid',
  studyMasteryAria: '{status}, retention {pct}%',
  studyMasteryAriaWithError: '{status} ({errorTag}), retention {pct}%',
  studyMasteryAriaNoPct: '{status}',
  studyMasteryAriaErrorNoPct: '{status} ({errorTag})',
  studyFieldMastery: 'Mastery',
  studyFieldRetrievability: 'Retention',
  studyFieldNextReview: 'Next review',
  studyFieldErrorTag: 'Error tag',
  studyMasteryLevelWeak: 'Weak',
  studyMasteryLevelLearning: 'Learning',
  studyMasteryLevelReviewing: 'Reviewing',
  studyMasteryLevelMastered: 'Mastered',
  studyMasteryLevelResolved: 'Resolved',
  studyMasteryLevelActive: 'Active',
  studyOpenDirectSource: 'Open source',
  studyQuizNode: 'Quiz this node',
  studyVariantPractice: 'Variant practice',
  studyPromptDrafted: 'Added study prompt to the chat composer',
  studyPromptSummaryPart: ' (summary: {summary})',
  studyPromptErrorPart: ', focusing on error "{errorTag}"',
  studyPromptSourcePart: ', referencing source: {source}',
  promptQuizNode: 'Run a quick active-recall check on concept "{label}"{summaryPart}{errorPart}{sourcePart}. Ask 1–2 focused questions first and wait for my answer before giving feedback.',
  promptVariantPractice: 'Create a variant practice exercise for concept "{label}"{summaryPart}{errorPart}{sourcePart}. When interactive exploration helps, open a small parameterizable interactive demo.',
}

/**
 * Interpolate `{param}` placeholders in a localized graph tool-card string.
 * @param template - Localized message template.
 * @param params - Optional parameter replacements.
 * @returns Formatted message string.
 */
export function formatGraphToolTemplate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (params === undefined) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (token, name: string) => (
    Object.hasOwn(params, name) ? String(params[name]) : token
  ))
}
