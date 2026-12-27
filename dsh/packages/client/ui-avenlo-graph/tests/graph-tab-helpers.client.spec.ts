// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { AnyGraphNode, GraphEdge } from '../src/client/graph.ts'
import {
  buildExpandSubgraphDraft,
  buildGraphExportDocument,
  buildInteractiveExplainDraft,
  formatAskSelectionDraft,
  formatStatus,
  interpolateTemplate,
  isEditableElementTarget,
  isGraphStatusError,
  isGraphStatusWarning,
  shouldShowGraphMiniMap,
} from '../src/client/graph-tab-helpers.ts'
import type { GraphKey } from '../src/client/locales.ts'

describe('graph-tab-helpers pure status, DOM target, and export helpers', () => {
  it('classifies error and warning status keys without overlapping normal status notices', () => {
    expect(isGraphStatusError(undefined)).toBe(false)
    expect(isGraphStatusError('autoSaveSaved')).toBe(false)
    expect(isGraphStatusError('externalConflict')).toBe(false)
    expect(isGraphStatusError('saveFailed')).toBe(true)
    expect(isGraphStatusError('exportCopyFailed')).toBe(true)
    expect(isGraphStatusError('exportGraphFailed')).toBe(true)
    expect(isGraphStatusError('renameFailed')).toBe(true)

    expect(isGraphStatusWarning(undefined)).toBe(false)
    expect(isGraphStatusWarning('saveFailed')).toBe(false)
    expect(isGraphStatusWarning('externalChange')).toBe(true)
    expect(isGraphStatusWarning('externalConflict')).toBe(true)
    expect(isGraphStatusWarning('workspaceTargetExists')).toBe(true)
  })

  it('detects native text-entry controls and contentEditable targets', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const editableDiv = document.createElement('div')
    Object.defineProperty(editableDiv, 'isContentEditable', { configurable: true, value: true })
    const plainDiv = document.createElement('div')

    expect(isEditableElementTarget(null)).toBe(false)
    expect(isEditableElementTarget(input)).toBe(true)
    expect(isEditableElementTarget(textarea)).toBe(true)
    expect(isEditableElementTarget(select)).toBe(true)
    expect(isEditableElementTarget(editableDiv)).toBe(true)
    expect(isEditableElementTarget(plainDiv)).toBe(false)
  })

  it('serializes export document with displayTitle and measured dimensions while skipping invalid sizes', () => {
    const nodes: AnyGraphNode[] = [
      {
        id: 'n-measured',
        type: 'graph',
        position: { x: 10, y: 20 },
        width: 180,
        height: 80,
        measured: { width: 240, height: 112 },
        data: { label: 'Measured Node' },
      },
      {
        id: 'n-invalid',
        type: 'graph',
        position: { x: 300, y: 20 },
        width: 0,
        height: Number.NaN,
        data: { label: 'Zero Box' },
      },
    ]
    const edges: GraphEdge[] = [
      { id: 'e-1', source: 'n-measured', target: 'n-invalid', label: 'links' },
    ]

    const doc = buildGraphExportDocument(
      { nodes, edges, documentMeta: { name: 'Raw Meta Name' } },
      'Friendly Export Title',
    )

    expect(doc.name).toBe('Friendly Export Title')
    expect(doc.nodes).toHaveLength(2)
    expect(doc.edges).toHaveLength(1)
    expect(doc.nodes[0]?.width).toBe(240)
    expect(doc.nodes[0]?.height).toBe(112)
    expect(doc.nodes[1]?.width).toBeUndefined()
    expect(doc.nodes[1]?.height).toBeUndefined()
  })

  it('interpolates templates in a single pass without cross-placeholder leakage or $& replacement injection', () => {
    const dict: Readonly<Record<string, string>> = {
      title: '知识图谱',
      askExplainHint: 'HINT',
      promptAskSelection: '图={name} 选区={selection}',
      promptAskSelectionNodes: '图={name} 节点={nodes}',
      selectionNone: '无',
      selectionNodes: '节点：',
      selectionEdges: '边：',
      promptExpandSubgraph: '图={graphName} 路径={filePath} 节点={nodeLabel}({nodeId})',
      promptInteractiveExplain: '图={graphName} 文件={filePart} 节点={nodePart} 邻居={neighborsPart}',
      explainNeighborsPrefix: '邻居:{neighbors}',
      saveFailed: 'ERR a={a} b={b}',
    }
    const t = (key: GraphKey): string => dict[key] ?? key

    expect(interpolateTemplate('a={a} b={b} c={toString}', { a: '{b} $&', b: 'REAL_B' }))
      .toBe('a={b} $& b=REAL_B c={toString}')
    expect(formatStatus(t, { key: 'saveFailed', params: { a: '{b} $&', b: 'REAL_B' } }))
      .toBe('ERR a={b} $& b=REAL_B')
    expect(formatAskSelectionDraft(t, 'Foo {selection} $&', [], []))
      .toBe('HINT\n图=Foo {selection} $& 选区=无')
    const sampleNode: AnyGraphNode = {
      id: 'n1',
      type: 'graph',
      position: { x: 0, y: 0 },
      selected: true,
      data: { label: 'REAL_LABEL' },
    }
    expect(buildExpandSubgraphDraft({
      t,
      graphTitle: '{nodeLabel} $&',
      filePath: 'sub.graph.json',
      node: sampleNode,
    })).toBe('图={nodeLabel} $& 路径=sub.graph.json 节点=REAL_LABEL(n1)')
    expect(buildInteractiveExplainDraft({
      t,
      graphTitle: '{nodePart} $&',
      filePath: 'g.graph.json',
      targetNodes: [sampleNode],
      allNodes: [sampleNode],
      allEdges: [],
    })).toBe('图={nodePart} $& 文件= (g.graph.json)  节点=「REAL_LABEL」(n1) 邻居=')
  })

  it('hides the MiniMap on empty or starter canvases (<= 3 close nodes) and reveals it once the graph grows', () => {
    const makeNode = (id: string, x: number, y: number): AnyGraphNode => ({
      id,
      type: 'graph',
      position: { x, y },
      data: { label: id },
    })
    const starter = [
      makeNode('start', 40, 160),
      makeNode('step', 320, 170),
      makeNode('choice', 600, 130),
    ]
    expect(shouldShowGraphMiniMap([], true)).toBe(false)
    expect(shouldShowGraphMiniMap(starter, true)).toBe(false)
    expect(shouldShowGraphMiniMap([...starter, makeNode('n4', 880, 160)], true)).toBe(true)
    expect(shouldShowGraphMiniMap([...starter, makeNode('n4', 880, 160)], false)).toBe(false)
    expect(shouldShowGraphMiniMap([makeNode('a', 0, 0), makeNode('b', 1600, 0)], true)).toBe(true)
  })
})
