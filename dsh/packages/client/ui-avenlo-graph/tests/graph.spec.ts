import { Position } from '@xyflow/react'
import { describe, expect, it, vi } from 'vitest'
import {
  EDGE_KINDS as HOST_EDGE_KINDS,
  FRAME_COLORS as HOST_FRAME_COLORS,
  GRAPH_ATTACHMENT_EXTENSION_PATTERN as HOST_GRAPH_ATTACHMENT_EXTENSION_PATTERN,
  GRAPH_SOURCE_KINDS as HOST_GRAPH_SOURCE_KINDS,
  GRAPH_TYPES as HOST_GRAPH_TYPES,
  MATERIAL_KINDS as HOST_MATERIAL_KINDS,
  MAX_GRAPH_ATTACHMENT_BYTES as HOST_MAX_GRAPH_ATTACHMENT_BYTES,
  NODE_CERTAINTIES as HOST_NODE_CERTAINTIES,
  NODE_KINDS as HOST_NODE_KINDS,
  NODE_SHAPES as HOST_NODE_SHAPES,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import {
  buildGraphEdgeRoutingHints,
  computeOrthogonalEdgePath,
  parallelEdgeSlot,
  routeEdge,
  shouldRouteVertically,
} from '../src/client/edge-path.ts'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_ATTACHMENT_EXTENSION_PATTERN, GRAPH_SOURCE_KINDS, GRAPH_TYPES,
  MATERIAL_KINDS, MAX_GRAPH_ATTACHMENT_BYTES, NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
  emptyGraph, formatSourceRef, fromGraph, nextGraphId, parseGraph, toEdges, toNodes,
} from '../src/client/graph.ts'

const docWithNode = (patch: Record<string, unknown>): string => JSON.stringify({
  format: 'avenlo-graph', version: 1,
  nodes: [
    { id: 'a', label: 'A', x: 0, y: 0 },
    { id: 'b', label: 'B', x: 1, y: 1, ...patch },
  ],
  edges: [{ id: 'e', source: 'a', target: 'b' }],
})

const docWithEdge = (patch: Record<string, unknown>): string => JSON.stringify({
  format: 'avenlo-graph', version: 1,
  nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }, { id: 'b', label: 'B', x: 1, y: 1 }],
  edges: [{ id: 'e', source: 'a', target: 'b', ...patch }],
})

describe('Avenlo graph file', () => {
  it('round-trips a graph through React Flow nodes and edges', () => {
    const graph = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      name: 'demo',
      nodes: [
        { id: 'api', label: 'API', description: 'gateway', x: 10, y: 20 },
        { id: 'db', label: 'Database', x: 200, y: 20 },
      ],
      edges: [{ id: 'api-db', source: 'api', target: 'db', label: 'SQL' }],
    }
    const nodes = toNodes(graph)
    const edges = toEdges(graph)
    expect(nodes[0]).toMatchObject({ id: 'api', position: { x: 10, y: 20 }, data: { label: 'API', description: 'gateway' } })
    expect(edges[0]).toMatchObject({ id: 'api-db', source: 'api', target: 'db', label: 'SQL' })
    expect(fromGraph(nodes, edges, 'demo')).toEqual(graph)
  })

  it('rejects unrelated JSON and malformed nodes', () => {
    expect(parseGraph('not json')).toBeNull()
    expect(parseGraph(JSON.stringify({ hello: 'world' }))).toBeNull()
    expect(parseGraph(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 1 }], edges: [] }))).toBeNull()
  })

  it('rejects a non-numeric version', () => {
    const nodes = [{ id: 'a', label: 'A', x: 0, y: 0 }]
    expect(parseGraph(JSON.stringify({ format: 'avenlo-graph', version: '1', nodes, edges: [] }))).toBeNull()
    expect(parseGraph(JSON.stringify({ format: 'avenlo-graph', version: 2, nodes, edges: [] }))).toBeNull()
  })

  it('routes clearly vertical edges through the top and bottom ports', () => {
    const graph = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      nodes: [
        { id: 'top', label: 'Top', x: 0, y: 0 },
        { id: 'bottom', label: 'Bottom', x: 20, y: 300 },
        { id: 'side', label: 'Side', x: 400, y: 10 },
      ],
      edges: [
        { id: 'down', source: 'top', target: 'bottom' },
        { id: 'across', source: 'top', target: 'side' },
        { id: 'up', source: 'bottom', target: 'top' },
      ],
    }
    const edges = toEdges(graph)
    expect(edges[0]).toMatchObject({ sourceHandle: 'bottom', targetHandle: 'top' })
    expect(edges[1]?.sourceHandle).toBeUndefined()
    expect(edges[1]?.targetHandle).toBeUndefined()
    expect(edges[2]?.sourceHandle).toBeUndefined()
    expect(edges[2]?.targetHandle).toBeUndefined()
  })

  it('starts with a three-shape sample', () => {
    const graph = emptyGraph()
    expect(graph.nodes.map(node => node.shape)).toEqual(['startend', 'process', 'decision'])
    expect(graph.edges).toHaveLength(2)
  })

  it('round-trips frame regions with size, color and carry', () => {
    const graph = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      nodes: [
        { id: 'f1', label: '区域', x: 10, y: 20, kind: 'frame' as const, width: 400, height: 260, color: 'amber' as const, carry: true },
        { id: 'n1', label: '卡片', x: 0, y: 0 },
      ],
      edges: [],
    }
    const nodes = toNodes(graph)
    expect(nodes[0]).toMatchObject({
      id: 'f1', type: 'frame', position: { x: 10, y: 20 }, width: 400, height: 260, zIndex: -1,
      data: { label: '区域', color: 'amber', carry: true },
    })
    expect(nodes[1]?.type).toBe('graph')
    expect(fromGraph(nodes, [])).toMatchObject({
      nodes: [
        { id: 'f1', label: '区域', kind: 'frame', width: 400, height: 260, color: 'amber', carry: true },
        { id: 'n1', label: '卡片' },
      ],
    })
  })

  it('rejects frames with an unknown kind or color', () => {
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, edges: [],
      nodes: [{ id: 'f', label: 'x', x: 0, y: 0, kind: 'box' }],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, edges: [],
      nodes: [{ id: 'f', label: 'x', x: 0, y: 0, kind: 'frame', color: 'red' }],
    }))).toBeNull()
  })

  it('round-trips material nodes and rejects bad fields', () => {
    const graph = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      nodes: [
        { id: 'n1', label: '笔记', x: 0, y: 0, kind: 'note' as const, content: '正文' },
        { id: 'f1', label: 'a.txt', x: 10, y: 10, kind: 'file' as const, fileName: 'a.txt', mime: 'text/plain' },
        { id: 'l1', label: 'example.com', x: 20, y: 20, kind: 'link' as const, href: 'https://example.com' },
      ],
      edges: [],
    }
    const nodes = toNodes(graph)
    expect(nodes[0]).toMatchObject({ type: 'material', data: { material: 'note', content: '正文' } })
    expect(nodes[1]).toMatchObject({ type: 'material', data: { material: 'file', fileName: 'a.txt', mime: 'text/plain' } })
    expect(nodes[2]).toMatchObject({ type: 'material', data: { material: 'link', href: 'https://example.com' } })
    expect(fromGraph(nodes, [])).toMatchObject({
      nodes: [
        { id: 'n1', kind: 'note', content: '正文' },
        { id: 'f1', kind: 'file', fileName: 'a.txt', mime: 'text/plain' },
        { id: 'l1', kind: 'link', href: 'https://example.com' },
      ],
    })
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, edges: [],
      nodes: [{ id: 'x', label: 'x', x: 0, y: 0, kind: 'note', content: 5 }],
    }))).toBeNull()
  })

  it('round-trips node shapes and rejects unknown ones', () => {
    const graph = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      nodes: [{ id: 'c1', label: 'User', x: 0, y: 0, shape: 'class' as const, attributes: ['+ id: string'], methods: ['+ save(): void'] }],
      edges: [],
    }
    const nodes = toNodes(graph)
    expect(nodes[0]).toMatchObject({ data: { shape: 'class', attributes: ['+ id: string'], methods: ['+ save(): void'] } })
    expect(fromGraph(nodes, [])).toMatchObject({ nodes: [{ shape: 'class', attributes: ['+ id: string'], methods: ['+ save(): void'] }] })
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, edges: [],
      nodes: [{ id: 'x', label: 'x', x: 0, y: 0, shape: 'diamond' }],
    }))).toBeNull()
  })

  it('accepts the same shape, kind, color and edgeKind samples as the Host parser', () => {
    const nodes = [
      ...NODE_SHAPES.map((shape, index) => ({ id: `shape-${shape}`, label: shape, x: index + 0.5, y: index + 0.25, shape })),
      ...FRAME_COLORS.map((color, index) => ({
        id: `frame-${color}`, label: color, x: index, y: index, kind: 'frame' as const,
        color, carry: true, width: 400, height: 260,
      })),
      { id: 'note', label: '笔记', x: 0, y: 0, kind: 'note' as const, content: '正文' },
      { id: 'file', label: 'a.txt', x: 0, y: 0, kind: 'file' as const, fileName: 'a.txt', mime: 'text/plain' },
      { id: 'link', label: '站点', x: 0, y: 0, kind: 'link' as const, href: 'https://example.com' },
    ]
    const edges = EDGE_KINDS.map(edgeKind => ({
      id: `edge-${edgeKind}`, source: 'shape-card', target: 'shape-process', edgeKind, label: '流向',
    }))
    expect(parseGraph(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes, edges }))).not.toBeNull()
  })

  it.each([
    ['shape', { shape: 'diamond' }],
    ['attributes', { attributes: 'owner' }],
    ['color', { kind: 'frame', color: 'red' }],
    ['carry', { kind: 'frame', carry: 'yes' }],
    ['width', { kind: 'frame', width: '400' }],
    ['kind-string', { kind: 'box' }],
    ['kind-number', { kind: 5 }],
    ['content', { kind: 'note', content: 5 }],
    ['href-javascript', { kind: 'link', href: 'javascript:alert(1)' }],
    ['href-javascript-space', { kind: 'link', href: '  JAVASCRIPT:alert(1)' }],
    ['href-data', { kind: 'link', href: 'data:text/html,<script>alert(1)</script>' }],
    ['href-vbscript', { kind: 'link', href: 'vbscript:msgbox(1)' }],
    ['href-ftp', { kind: 'link', href: 'ftp://example.com/file' }],
  ] as Array<[string, Record<string, unknown>]>)('rejects node field %s outside the shared shape', (_label, patch) => {
    expect(parseGraph(docWithNode(patch))).toBeNull()
  })

  it('allows empty and http(s) node href values', () => {
    expect(parseGraph(docWithNode({ kind: 'link', href: '' }))).not.toBeNull()
    expect(parseGraph(docWithNode({ kind: 'link', href: 'http://localhost:3000/a' }))).not.toBeNull()
    expect(parseGraph(docWithNode({ kind: 'link', href: '  https://example.com/docs?q=1  ' }))).not.toBeNull()
  })

  it.each([
    ['edgeKind', { edgeKind: 'flow' }],
    ['label', { label: 5 }],
  ] as Array<[string, Record<string, unknown>]>)('rejects edge field %s outside the shared shape', (_label, patch) => {
    expect(parseGraph(docWithEdge(patch))).toBeNull()
  })

  it('rejects non-finite coordinates', () => {
    const infinite = '{"format":"avenlo-graph","version":1,"nodes":[{"id":"a","label":"A","x":1e999,"y":0}],"edges":[]}'
    expect(parseGraph(infinite)).toBeNull()
  })

  it('rejects duplicate node ids, duplicate edge ids and dangling edges', () => {
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }, { id: 'a', label: 'A2', x: 1, y: 1 }],
      edges: [],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }, { id: 'b', label: 'B', x: 1, y: 1 }],
      edges: [{ id: 'e1', source: 'a', target: 'b' }, { id: 'e1', source: 'b', target: 'a' }],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [{ id: 'e1', source: 'a', target: 'ghost' }],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [{ id: 'e1', source: 'ghost', target: 'a' }],
    }))).toBeNull()
  })

  it('round-trips unknown node, edge and top-level fields without rounding coordinates', () => {
    const text = JSON.stringify({
      format: 'avenlo-graph', version: 1, name: '示例',
      author: { name: 'alice' }, tags: ['x'],
      nodes: [
        { id: 'a', label: 'A', x: 1.25, y: 2.5, shape: 'process', owner: 'ops', nested: { deep: [1, 2] } },
        { id: 'b', label: 'B', x: 3.75, y: 4.25, description: '说明' },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b', label: '流向', edgeKind: 'association', weight: 3 }],
    })
    const parsed = parseGraph(text)
    if (parsed === null) throw new Error('parseGraph should accept a graph with unknown fields')
    expect(parsed.extra).toEqual({ author: { name: 'alice' }, tags: ['x'] })
    expect(parsed.nodes[0]?.extra).toEqual({ owner: 'ops', nested: { deep: [1, 2] } })
    expect(parsed.edges[0]?.extra).toEqual({ weight: 3 })
    expect(fromGraph(toNodes(parsed), toEdges(parsed), 'diagram.graph.json')).toEqual({
      format: 'avenlo-graph', version: 1, name: '示例',
      author: { name: 'alice' }, tags: ['x'],
      nodes: [
        { id: 'a', label: 'A', x: 1.25, y: 2.5, shape: 'process', owner: 'ops', nested: { deep: [1, 2] } },
        { id: 'b', label: 'B', x: 3.75, y: 4.25, description: '说明' },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b', label: '流向', edgeKind: 'association', weight: 3 }],
    })
  })

  it('keeps fractional frame sizes without rounding', () => {
    const parsed = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'f', label: '区域', x: 0.5, y: 1.5, kind: 'frame', width: 400.5, height: 260.25, color: 'sky', carry: false }],
      edges: [],
    }))
    if (parsed === null) throw new Error('parseGraph should accept a frame')
    expect(fromGraph(toNodes(parsed), []).nodes[0]).toMatchObject({
      x: 0.5, y: 1.5, width: 400.5, height: 260.25,
    })
  })

  it('round-trips known fields that do not apply to the node kind', () => {
    const parsed = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [
        { id: 'f', label: 'F', x: 0, y: 0, kind: 'frame', color: 'gray', carry: false, width: 400, height: 260, shape: 'class', description: '区域说明' },
        { id: 'n', label: 'N', x: 10, y: 10, kind: 'note', content: '正文', width: 120, color: 'amber' },
      ],
      edges: [],
    }))
    if (parsed === null) throw new Error('parseGraph should accept mixed node fields')
    const output = fromGraph(toNodes(parsed), [])
    expect(output.nodes[0]).toMatchObject({ shape: 'class', description: '区域说明' })
    expect(output.nodes[1]).toMatchObject({ width: 120, color: 'amber' })
  })

  it('keeps an explicit document name separate from the file name', () => {
    const named = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, name: '流程图',
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [],
    }))
    if (named === null) throw new Error('parseGraph should accept an explicit name')
    expect(fromGraph(toNodes(named), [], 'renamed.graph.json').name).toBe('流程图')

    const unnamed = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [],
    }))
    if (unnamed === null) throw new Error('parseGraph should accept a graph without a name')
    expect(fromGraph(toNodes(unnamed), [], 'renamed.graph.json').name).toBe('renamed.graph.json')
  })

  it('keeps client schema constants identical to @deepseek-ai/dsh-avenlo-graph/types', () => {
    expect(GRAPH_TYPES).toEqual(HOST_GRAPH_TYPES)
    expect(NODE_SHAPES).toEqual(HOST_NODE_SHAPES)
    expect(EDGE_KINDS).toEqual(HOST_EDGE_KINDS)
    expect(FRAME_COLORS).toEqual(HOST_FRAME_COLORS)
    expect(MATERIAL_KINDS).toEqual(HOST_MATERIAL_KINDS)
    expect(NODE_KINDS).toEqual(HOST_NODE_KINDS)
    expect(GRAPH_SOURCE_KINDS).toEqual(HOST_GRAPH_SOURCE_KINDS)
    expect(NODE_CERTAINTIES).toEqual(HOST_NODE_CERTAINTIES)
    expect(MAX_GRAPH_ATTACHMENT_BYTES).toBe(HOST_MAX_GRAPH_ATTACHMENT_BYTES)
    expect(GRAPH_ATTACHMENT_EXTENSION_PATTERN.source).toBe(
      HOST_GRAPH_ATTACHMENT_EXTENSION_PATTERN.source,
    )
    expect(GRAPH_ATTACHMENT_EXTENSION_PATTERN.flags).toBe(
      HOST_GRAPH_ATTACHMENT_EXTENSION_PATTERN.flags,
    )
  })

  it('round-trips graphType, sources, certainty and frame collapsed while rejecting invalid inputs', () => {
    const doc = {
      format: 'avenlo-graph' as const,
      version: 1 as const,
      name: '架构示意',
      graphType: 'architecture' as const,
      nodes: [
        { id: 'f1', label: '核心层', x: 0, y: 0, kind: 'frame' as const, width: 480, height: 280, color: 'sky' as const, carry: true, collapsed: true },
        {
          id: 'n1',
          label: '鉴权网关',
          x: 40,
          y: 60,
          certainty: 'verified' as const,
          sources: [
            { kind: 'file' as const, label: '网关源码', path: 'src/gateway.ts', line: 42 },
            { kind: 'kb' as const, label: '安全规范', path: 'docs/security.pdf', page: 8 },
            { kind: 'url' as const, label: 'RFC', href: 'https://example.com/rfc' },
            { kind: 'session' as const, label: '本轮讨论' },
          ],
        },
      ],
      edges: [],
    }
    const parsed = parseGraph(JSON.stringify(doc))
    expect(parsed).not.toBeNull()
    const nodes = toNodes(parsed!)
    expect(fromGraph(nodes, [], 'fallback.graph.json')).toEqual(doc)
    expect(formatSourceRef(doc.nodes[1]!.sources![0]!)).toBe('src/gateway.ts:42')
    expect(formatSourceRef(doc.nodes[1]!.sources![1]!)).toBe('docs/security.pdf p.8')

    // Empty graph preserves graphType too.
    const emptyTyped = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, name: '空白探索', graphType: 'exploration', nodes: [], edges: [],
    }))
    expect(fromGraph(toNodes(emptyTyped!), [])).toMatchObject({ name: '空白探索', graphType: 'exploration' })

    // Rejections
    expect(parseGraph(JSON.stringify({ ...doc, graphType: 'unknown' }))).toBeNull()
    expect(parseGraph(docWithNode({ certainty: 'probably' }))).toBeNull()
    expect(parseGraph(docWithNode({ kind: 'frame', collapsed: 1 }))).toBeNull()
    expect(parseGraph(docWithNode({ sources: [{ kind: 'url', label: 'bad', href: 'javascript:alert(1)' }] }))).toBeNull()
    expect(parseGraph(docWithNode({ sources: [{ kind: 'file', label: 'bad', path: '../outside.ts' }] }))).toBeNull()
    expect(parseGraph(docWithNode({ sources: [{ kind: 'file', label: 'bad', path: '/etc/passwd' }] }))).toBeNull()
    expect(parseGraph(docWithNode({ sources: [{ kind: 'file', label: 'bad', path: 'src/a.ts', line: 0 }] }))).toBeNull()
  })

  it('mints unique IDs even when Date.now() returns the same millisecond', () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const ids = Array.from({ length: 20 }, () => nextGraphId('n'))
      expect(new Set(ids).size).toBe(20)
    } finally {
      spy.mockRestore()
    }
  })

  it('round-trips top-level unknown fields and document name even when nodes is empty', () => {
    const parsed = parseGraph('{"format":"avenlo-graph","version":1,"name":"空图","author":{"name":"alice"},"tags":["x"],"__proto__":{"role":"custom"},"nodes":[],"edges":[]}')
    if (parsed === null) throw new Error('parseGraph should accept top-level unknown fields on an empty graph')
    expect(parsed.extra).toMatchObject({ author: { name: 'alice' }, tags: ['x'] })
    expect(Object.prototype.hasOwnProperty.call(parsed.extra, '__proto__')).toBe(true)
    const nodes = toNodes(parsed)
    const edges = toEdges(parsed)
    expect(nodes).toEqual([])
    expect(edges).toEqual([])
    const roundTripped = fromGraph(nodes, edges, 'renamed.graph.json')
    expect(roundTripped).toMatchObject({
      format: 'avenlo-graph', version: 1, name: '空图',
      author: { name: 'alice' }, tags: ['x'],
      nodes: [], edges: [],
    })
    expect(Object.prototype.hasOwnProperty.call(roundTripped, '__proto__')).toBe(true)
    expect(JSON.stringify(roundTripped)).toContain('"__proto__"')

    const unnamed = parseGraph(JSON.stringify({
      format: 'avenlo-graph', version: 1, author: 'alice', nodes: [], edges: [],
    }))
    if (unnamed === null) throw new Error('parseGraph should accept an unnamed empty graph with extra fields')
    expect(fromGraph(toNodes(unnamed), toEdges(unnamed), 'renamed.graph.json')).toEqual({
      format: 'avenlo-graph', version: 1, name: 'renamed.graph.json', author: 'alice', nodes: [], edges: [],
    })
    expect(fromGraph([], [], 'renamed.graph.json', unnamed)).toEqual({
      format: 'avenlo-graph', version: 1, name: 'renamed.graph.json', author: 'alice', nodes: [], edges: [],
    })
  })

  it('preserves unknown keys that look like prototype members', () => {
    const parsed = parseGraph('{"format":"avenlo-graph","version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0,"__proto__":{"role":"custom"}}],"edges":[]}')
    if (parsed === null) throw new Error('parseGraph should accept prototype-like keys')
    expect(parsed.nodes[0]?.extra).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(parsed.nodes[0]?.extra, '__proto__')).toBe(true)
    const output = fromGraph(toNodes(parsed), [])
    expect(Object.prototype.hasOwnProperty.call(output.nodes[0], '__proto__')).toBe(true)
    expect(JSON.stringify(output)).toContain('"__proto__"')
  })

  it('round-trips card collapsed state through parseGraph, toNodes, and fromGraph (E9)', () => {
    const parsed = parseGraph(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: '折叠状态测试',
      nodes: [
        { id: 'c1', label: '已折叠卡片', x: 0, y: 0, collapsed: true },
        { id: 'c2', label: '展开卡片', x: 300, y: 0 },
      ],
      edges: [],
    }))
    expect(parsed).not.toBeNull()
    const rfNodes = toNodes(parsed!)
    expect(rfNodes[0]?.data).toMatchObject({ label: '已折叠卡片', collapsed: true })
    expect(rfNodes[1]?.data).not.toHaveProperty('collapsed')
    const serialized = fromGraph(rfNodes, [])
    expect(serialized.nodes[0]?.collapsed).toBe(true)
    expect(serialized.nodes[1]?.collapsed).toBeUndefined()
  })

  it('assigns symmetric slots and non-overlapping midpoint curves to parallel and bidirectional edges (E8)', () => {
    const pairEdges = [
      { id: 'e-fwd', source: 'a', target: 'b' },
      { id: 'e-rev', source: 'b', target: 'a' },
    ]
    expect(parallelEdgeSlot([{ id: 'solo', source: 'a', target: 'b' }], 'solo', 'a', 'b')).toBe(0)
    const slotFwd = parallelEdgeSlot(pairEdges, 'e-fwd', 'a', 'b')
    const slotRev = parallelEdgeSlot(pairEdges, 'e-rev', 'b', 'a')
    expect(slotFwd).toBe(-0.5)
    expect(slotRev).toBe(0.5)

    // Bidirectional edges (A->B and B->A) must bow to opposite sides with separated midpoints.
    const [pathFwd, labelXFwd, labelYFwd] = routeEdge({
      sourceX: 0,
      sourceY: 0,
      sourcePosition: Position.Right,
      targetX: 300,
      targetY: 0,
      targetPosition: Position.Left,
      parallelOffset: slotFwd,
    })
    const [pathRev, labelXRev, labelYRev] = routeEdge({
      sourceX: 300,
      sourceY: 0,
      sourcePosition: Position.Left,
      targetX: 0,
      targetY: 0,
      targetPosition: Position.Right,
      parallelOffset: slotRev,
    })
    expect(pathFwd).not.toBe(pathRev)
    expect(Math.hypot(labelXFwd - labelXRev, labelYFwd - labelYRev)).toBeGreaterThanOrEqual(40)

    const triple = [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'a', target: 'b' },
      { id: 'e3', source: 'b', target: 'a' },
    ]
    expect([
      parallelEdgeSlot(triple, 'e1', 'a', 'b'),
      parallelEdgeSlot(triple, 'e2', 'a', 'b'),
      parallelEdgeSlot(triple, 'e3', 'b', 'a'),
    ]).toEqual([-1, 0, 1])
  })

  it('routes cross-column layer edges vertically and separates fan-out bus rails and edge labels', () => {
    expect(shouldRouteVertically(
      { x: 640, y: 40, width: 240, height: 100 },
      { x: 40, y: 300, width: 240, height: 100 },
    )).toBe(true)
    expect(shouldRouteVertically(
      { x: 40, y: 40, width: 240, height: 100 },
      { x: 440, y: 40, width: 240, height: 100 },
    )).toBe(false)

    const nodeEntries = [
      { id: 'dockerd', x: 40, y: 40, width: 220, height: 96, isFrame: false },
      { id: 'buildkit', x: 600, y: 40, width: 220, height: 96, isFrame: false },
      { id: 'img-store', x: 40, y: 280, width: 220, height: 96, isFrame: false },
      { id: 'network', x: 320, y: 280, width: 220, height: 96, isFrame: false },
      { id: 'volumes', x: 600, y: 280, width: 220, height: 96, isFrame: false },
      { id: 'runc', x: 600, y: 520, width: 220, height: 96, isFrame: false },
      { id: 'namespaces', x: 40, y: 760, width: 220, height: 96, isFrame: false },
      { id: 'cgroups', x: 320, y: 760, width: 220, height: 96, isFrame: false },
      { id: 'overlay2', x: 600, y: 760, width: 220, height: 96, isFrame: false },
    ]
    const nodes = new Map(nodeEntries.map(entry => [entry.id, entry]))
    const edges = [
      { id: 'e-write', source: 'buildkit', target: 'img-store', label: '写入镜像层' },
      { id: 'e-net', source: 'dockerd', target: 'network', label: '配置网络' },
      { id: 'e-vol', source: 'dockerd', target: 'volumes', label: '挂载卷' },
      { id: 'e-ns', source: 'runc', target: 'namespaces', label: '隔离进程' },
      { id: 'e-cg', source: 'runc', target: 'cgroups', label: '绑定配额' },
      { id: 'e-ov', source: 'runc', target: 'overlay2', label: '联合挂载' },
    ]
    const hints = buildGraphEdgeRoutingHints({ edges, nodes, routingMode: 'orthogonal' })
    expect(hints.get('e-ns')?.busOffset).not.toBe(hints.get('e-cg')?.busOffset)
    expect(hints.get('e-write')?.busOffset).not.toBe(hints.get('e-vol')?.busOffset)

    const boxes = edges.map((edge) => {
      const src = nodes.get(edge.source)!
      const tgt = nodes.get(edge.target)!
      const hint = hints.get(edge.id)!
      const [, labelX, labelY] = computeOrthogonalEdgePath({
        sourceX: src.x + src.width / 2,
        sourceY: src.y + src.height,
        sourcePosition: Position.Bottom,
        targetX: tgt.x + tgt.width / 2,
        targetY: tgt.y,
        targetPosition: Position.Top,
        sourceWidth: src.width,
        targetWidth: tgt.width,
        obstacles: nodeEntries.filter(n => n.id !== edge.source && n.id !== edge.target),
        endpointBoxes: [src, tgt],
        busOffset: hint.busOffset,
        avoidLabelBoxes: hint.avoidLabelBoxes,
        labelSize: hint.labelSize,
      })
      return {
        id: edge.id,
        x: labelX - hint.labelSize.width / 2,
        y: labelY - hint.labelSize.height / 2,
        width: hint.labelSize.width,
        height: hint.labelSize.height,
      }
    })
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!
        const b = boxes[j]!
        const overlap = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
        expect(overlap, `${a.id} vs ${b.id}`).toBe(false)
      }
    }
  })

  it('lifts horizontal edge labels vertically out of endpoint boxes when the horizontal gap is narrower than the label', () => {
    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ): boolean => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

    const src = { x: 0, y: 100, width: 172, height: 62 }
    const tgt = { x: 220, y: 100, width: 172, height: 62 } // 48px clear gap
    const labelSize = { width: 68, height: 26 }

    const [, lx, ly] = computeOrthogonalEdgePath({
      sourceX: src.x + src.width,
      sourceY: src.y + src.height / 2,
      sourcePosition: Position.Right,
      targetX: tgt.x,
      targetY: tgt.y + tgt.height / 2,
      targetPosition: Position.Left,
      sourceWidth: src.width,
      targetWidth: tgt.width,
      endpointBoxes: [src, tgt],
      labelSize,
    })
    const labelBox = {
      x: lx - labelSize.width / 2,
      y: ly - labelSize.height / 2,
      width: labelSize.width,
      height: labelSize.height,
    }
    expect(overlaps(labelBox, src)).toBe(false)
    expect(overlaps(labelBox, tgt)).toBe(false)
    expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(src.y - 8)

    // When an obstacle blocks the space above the narrow gap, fall back symmetrically below.
    const upperObstacle = { x: 140, y: 20, width: 120, height: 72 }
    const [, lxBelow, lyBelow] = computeOrthogonalEdgePath({
      sourceX: src.x + src.width,
      sourceY: src.y + src.height / 2,
      sourcePosition: Position.Right,
      targetX: tgt.x,
      targetY: tgt.y + tgt.height / 2,
      targetPosition: Position.Left,
      sourceWidth: src.width,
      targetWidth: tgt.width,
      obstacles: [upperObstacle],
      endpointBoxes: [src, tgt],
      labelSize,
    })
    const belowBox = {
      x: lxBelow - labelSize.width / 2,
      y: lyBelow - labelSize.height / 2,
      width: labelSize.width,
      height: labelSize.height,
    }
    expect(overlaps(belowBox, src)).toBe(false)
    expect(overlaps(belowBox, tgt)).toBe(false)
    expect(overlaps(belowBox, upperObstacle)).toBe(false)
    expect(belowBox.y).toBeGreaterThanOrEqual(src.y + src.height + 8)

    // Wide horizontal gap (>= labelWidth + 16) stays centered on the horizontal segment.
    const wideTgt = { x: 292, y: 100, width: 172, height: 62 } // 120px clear gap
    const [, lxWide, lyWide] = computeOrthogonalEdgePath({
      sourceX: src.x + src.width,
      sourceY: src.y + src.height / 2,
      sourcePosition: Position.Right,
      targetX: wideTgt.x,
      targetY: wideTgt.y + wideTgt.height / 2,
      targetPosition: Position.Left,
      sourceWidth: src.width,
      targetWidth: wideTgt.width,
      endpointBoxes: [src, wideTgt],
      labelSize,
    })
    expect(lyWide).toBe(src.y + src.height / 2)
    expect(overlaps({ x: lxWide - labelSize.width / 2, y: lyWide - labelSize.height / 2, ...labelSize }, src)).toBe(false)
    expect(overlaps({ x: lxWide - labelSize.width / 2, y: lyWide - labelSize.height / 2, ...labelSize }, wideTgt)).toBe(false)

    // Parallel narrow-gap edges separate cleanly above and below without colliding with nodes or each other.
    const nodes = new Map([
      ['a', { id: 'a', ...src, isFrame: false }],
      ['b', { id: 'b', ...tgt, isFrame: false }],
    ])
    const edges = [
      { id: 'e1', source: 'a', target: 'b', label: '订阅状态' },
      { id: 'e2', source: 'b', target: 'a', label: '状态回传' },
    ]
    const hints = buildGraphEdgeRoutingHints({ edges, nodes, routingMode: 'orthogonal' })
    const placed = edges.map((edge) => {
      const hint = hints.get(edge.id)!
      const [, x, y] = hint.routedPath!
      return {
        x: x - hint.labelSize.width / 2,
        y: y - hint.labelSize.height / 2,
        width: hint.labelSize.width,
        height: hint.labelSize.height,
      }
    })
    expect(overlaps(placed[0]!, src)).toBe(false)
    expect(overlaps(placed[0]!, tgt)).toBe(false)
    expect(overlaps(placed[1]!, src)).toBe(false)
    expect(overlaps(placed[1]!, tgt)).toBe(false)
    expect(overlaps(placed[0]!, placed[1]!)).toBe(false)
  })
})
