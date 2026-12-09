// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { AnyGraphNode, GraphEdge } from '../src/client/graph.ts'
import {
  buildGraphExportDocument,
  isEditableElementTarget,
  isGraphStatusError,
  isGraphStatusWarning,
} from '../src/client/graph-tab-helpers.ts'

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
})
