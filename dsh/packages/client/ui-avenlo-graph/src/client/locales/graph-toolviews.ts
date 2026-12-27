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
