import { describe, expect, it } from 'vitest'
import type { GraphFile } from '../src/client/graph.ts'
import { mergeGraphThreeWay } from '../src/client/merge.ts'

const baseGraph: GraphFile = {
  format: 'avenlo-graph',
  version: 1,
  name: 'Architecture',
  graphType: 'architecture',
  nodes: [
    { id: 'api', label: 'API', description: 'gateway', x: 100, y: 100, shape: 'component', certainty: 'verified' },
    { id: 'db', label: 'Database', x: 400, y: 100, shape: 'database' },
  ],
  edges: [
    { id: 'e1', source: 'api', target: 'db', label: 'SQL', edgeKind: 'dependency' },
  ],
}

describe('mergeGraphThreeWay', () => {
  it('merges disjoint node and edge additions/edits losslessly', () => {
    const local: GraphFile = {
      ...baseGraph,
      nodes: [
        { ...baseGraph.nodes[0]!, label: 'API Gateway' },
        baseGraph.nodes[1]!,
        { id: 'cache', label: 'Redis', x: 400, y: 300, shape: 'database' },
      ],
      edges: [
        ...baseGraph.edges,
        { id: 'e-local', source: 'api', target: 'cache', label: 'GET' },
      ],
    }
    const incoming: GraphFile = {
      ...baseGraph,
      nodes: [
        baseGraph.nodes[0]!,
        { ...baseGraph.nodes[1]!, description: 'PostgreSQL 16', certainty: 'verified' },
        { id: 'worker', label: 'Queue Worker', x: 700, y: 100, shape: 'process' },
      ],
      edges: [
        ...baseGraph.edges,
        { id: 'e-ai', source: 'worker', target: 'db', label: 'batch' },
      ],
    }

    const result = mergeGraphThreeWay(baseGraph, local, incoming)
    expect(result.ok).toBe(true)
    expect(result.conflicts).toEqual([])
    expect(result.changedByIncoming).toBe(true)
    expect(result.merged.nodes.map(n => n.id)).toEqual(['api', 'db', 'cache', 'worker'])
    expect(result.merged.nodes.find(n => n.id === 'api')?.label).toBe('API Gateway')
    expect(result.merged.nodes.find(n => n.id === 'db')).toMatchObject({
      description: 'PostgreSQL 16',
      certainty: 'verified',
    })
    expect(result.merged.edges.map(e => e.id)).toEqual(['e1', 'e-local', 'e-ai'])
  })

  it('auto-merges when user drags x/y coordinates while AI updates label, description, sources, and certainty on the same node', () => {
    const local: GraphFile = {
      ...baseGraph,
      nodes: [
        { ...baseGraph.nodes[0]!, x: 260, y: 340 },
        baseGraph.nodes[1]!,
      ],
    }
    const incoming: GraphFile = {
      ...baseGraph,
      nodes: [
        {
          ...baseGraph.nodes[0]!,
          x: 120,
          y: 110,
          label: 'Ingress API',
          description: 'Handles TLS and auth',
          certainty: 'inferred',
          sources: [{ kind: 'file', label: 'src/api.ts', path: 'src/api.ts', line: 24 }],
        },
        baseGraph.nodes[1]!,
      ],
    }

    const result = mergeGraphThreeWay(baseGraph, local, incoming)
    expect(result.ok).toBe(true)
    expect(result.conflicts).toEqual([])
    expect(result.merged.nodes[0]).toMatchObject({
      id: 'api',
      x: 260,
      y: 340,
      label: 'Ingress API',
      description: 'Handles TLS and auth',
      certainty: 'inferred',
      sources: [{ kind: 'file', label: 'src/api.ts', path: 'src/api.ts', line: 24 }],
    })
  })

  it('flags a semantic conflict when both user and AI modify the same semantic field to different values', () => {
    const local: GraphFile = {
      ...baseGraph,
      nodes: [{ ...baseGraph.nodes[0]!, label: 'User API Name' }, baseGraph.nodes[1]!],
    }
    const incoming: GraphFile = {
      ...baseGraph,
      nodes: [{ ...baseGraph.nodes[0]!, label: 'AI API Name' }, baseGraph.nodes[1]!],
    }

    const result = mergeGraphThreeWay(baseGraph, local, incoming)
    expect(result.ok).toBe(false)
    expect(result.conflicts).toEqual([
      {
        entity: 'node',
        id: 'api',
        label: 'User API Name',
        reason: 'both-modified',
        fields: ['label'],
      },
    ])
  })

  it('flags delete-modify and dangling-edge conflicts instead of silently dropping edits', () => {
    // Case 1: AI deletes `db` while user modified `db`.
    const localEditedDb: GraphFile = {
      ...baseGraph,
      nodes: [baseGraph.nodes[0]!, { ...baseGraph.nodes[1]!, description: 'User note' }],
    }
    const incomingDeletedDb: GraphFile = {
      ...baseGraph,
      nodes: [baseGraph.nodes[0]!],
      edges: [],
    }
    const deleteModify = mergeGraphThreeWay(baseGraph, localEditedDb, incomingDeletedDb)
    expect(deleteModify.ok).toBe(false)
    expect(deleteModify.conflicts.some(c => c.id === 'db' && c.reason === 'delete-modify')).toBe(true)

    // Case 2: User cleanly deletes `db` and `e1`, while AI adds a new edge pointing to `db`.
    const localDeletedDb: GraphFile = {
      ...baseGraph,
      nodes: [baseGraph.nodes[0]!],
      edges: [],
    }
    const incomingNewEdgeToDb: GraphFile = {
      ...baseGraph,
      nodes: [
        ...baseGraph.nodes,
        { id: 'audit', label: 'Audit', x: 600, y: 100 },
      ],
      edges: [
        ...baseGraph.edges,
        { id: 'e-audit', source: 'audit', target: 'db' },
      ],
    }
    const dangling = mergeGraphThreeWay(baseGraph, localDeletedDb, incomingNewEdgeToDb)
    expect(dangling.ok).toBe(false)
    expect(dangling.conflicts.some(c => c.id === 'e-audit' && c.reason === 'dangling-edge')).toBe(true)
  })

  it('preserves parentGraph, childGraph, and practiceTarget across 3-way merge and flags simultaneous conflicts', () => {
    const childPracticeTarget = { globs: ['practice/algo.ts'], allowGlobs: ['practice/algo.spec.ts'], label: 'Algo' }
    const base: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Child Graph',
      parentGraph: 'root.graph.json',
      nodes: [
        { id: 'n1', label: 'Module', x: 100, y: 100, childGraph: '.avenlo/graphs/mod.graph.json' },
        { id: 'n2', label: 'Practice', x: 300, y: 100, practiceTarget: childPracticeTarget },
      ],
      edges: [],
    }
    const localMoved: GraphFile = {
      ...base,
      nodes: [
        { ...base.nodes[0]!, x: 180 },
        base.nodes[1]!,
      ],
    }
    const incomingUpdated: GraphFile = {
      ...base,
      nodes: [
        { ...base.nodes[0]!, label: 'Module v2' },
        { ...base.nodes[1]!, practiceTarget: { ...childPracticeTarget, globs: ['practice/binary-search.ts'] } },
      ],
    }
    const clean = mergeGraphThreeWay(base, localMoved, incomingUpdated)
    expect(clean.ok).toBe(true)
    expect(clean.merged.parentGraph).toBe('root.graph.json')
    expect(clean.merged.nodes[0]).toMatchObject({ x: 180, label: 'Module v2', childGraph: '.avenlo/graphs/mod.graph.json' })
    expect(clean.merged.nodes[1]?.practiceTarget).toEqual({
      ...childPracticeTarget,
      globs: ['practice/binary-search.ts'],
    })

    const conflictingIncoming: GraphFile = {
      ...base,
      parentGraph: 'other.graph.json',
      nodes: [
        { ...base.nodes[0]!, childGraph: '.avenlo/graphs/other.graph.json' },
        base.nodes[1]!,
      ],
    }
    const conflictingLocal: GraphFile = {
      ...base,
      parentGraph: 'local-parent.graph.json',
      nodes: [
        { ...base.nodes[0]!, childGraph: '.avenlo/graphs/local-mod.graph.json' },
        base.nodes[1]!,
      ],
    }
    const conflicted = mergeGraphThreeWay(base, conflictingLocal, conflictingIncoming)
    expect(conflicted.ok).toBe(false)
    expect(conflicted.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity: 'graph', reason: 'both-modified', fields: ['parentGraph'] }),
      expect.objectContaining({ entity: 'node', id: 'n1', reason: 'both-modified', fields: ['childGraph'] }),
    ]))
  })

  it('3-way merges top-level parentNodeId and reports conflicting simultaneous edits', () => {
    const base: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Containerd',
      parentGraph: 'docker.graph.json',
      parentNodeId: 'n-containerd',
      nodes: [{ id: 'shim', label: 'Shim', x: 0, y: 0 }],
      edges: [],
    }
    const localUnchangedMeta: GraphFile = {
      ...base,
      nodes: [{ id: 'shim', label: 'Shim', x: 100, y: 80 }],
    }
    const incomingRelinked: GraphFile = {
      ...base,
      parentNodeId: 'n-runtime',
    }
    const adopted = mergeGraphThreeWay(base, localUnchangedMeta, incomingRelinked)
    expect(adopted.ok).toBe(true)
    expect(adopted.merged.parentNodeId).toBe('n-runtime')
    expect(adopted.merged.nodes[0]?.x).toBe(100)

    const localRelinked: GraphFile = {
      ...base,
      parentNodeId: 'n-local-parent',
    }
    const collided = mergeGraphThreeWay(base, localRelinked, incomingRelinked)
    expect(collided.ok).toBe(false)
    expect(collided.conflicts).toEqual([
      expect.objectContaining({ entity: 'graph', reason: 'both-modified', fields: ['parentNodeId'] }),
    ])
  })
})
