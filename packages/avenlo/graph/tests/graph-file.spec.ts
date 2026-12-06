import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_SOURCE_KINDS, GRAPH_TYPES,
  MATERIAL_KINDS, NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { isSafeRelativeSourcePath, parseGraphJson, resolveInside } from '../src/graph-file.ts'

const valid = {
  format: 'avenlo-graph',
  version: 1,
  name: '示例',
  nodes: [
    { id: 'a', label: '开始', x: 0, y: 0, shape: 'startend' },
    { id: 'b', label: '处理', x: 120, y: 40, description: '步骤', attributes: ['owner'] },
  ],
  edges: [{ id: 'e1', source: 'a', target: 'b', edgeKind: 'association' }],
}

const SHAPES = NODE_SHAPES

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

describe('parseGraphJson', () => {
  it('解析合法图并保留节点、边与可选字段', () => {
    const graph = parseGraphJson(JSON.stringify(valid))
    expect(graph.format).toBe('avenlo-graph')
    expect(graph.version).toBe(1)
    expect(graph.name).toBe('示例')
    expect(graph.nodes).toHaveLength(2)
    expect(graph.edges).toHaveLength(1)
  })

  it('拒绝错误 format', () => {
    expect(() => parseGraphJson(JSON.stringify({ ...valid, format: 'other' }))).toThrow(/format/)
  })

  it('拒绝缺少必填字段的节点与边', () => {
    expect(() => parseGraphJson(JSON.stringify({ ...valid, nodes: [{ id: 'a', x: 0, y: 0 }] }))).toThrow(/label/)
    expect(() => parseGraphJson(JSON.stringify({ ...valid, edges: [{ id: 'e', target: 'b' }] }))).toThrow(/source/)
  })

  it('拒绝悬空边', () => {
    const dangling = { ...valid, edges: [{ id: 'e', source: 'a', target: 'missing' }] }
    expect(() => parseGraphJson(JSON.stringify(dangling))).toThrow(/missing/)
    const danglingSource = { ...valid, edges: [{ id: 'e', source: 'ghost', target: 'b' }] }
    expect(() => parseGraphJson(JSON.stringify(danglingSource))).toThrow(/ghost/)
  })

  it('拒绝非法 JSON 与错误版本', () => {
    expect(() => parseGraphJson('{')).toThrow(/JSON/)
    expect(() => parseGraphJson(JSON.stringify({ ...valid, version: 2 }))).toThrow(/version/)
    expect(() => parseGraphJson(JSON.stringify({ ...valid, version: '1' }))).toThrow(/version/)
  })

  it('接受与客户端一致的 shape、kind、color、edgeKind 枚举样例', () => {
    const nodes = [
      ...SHAPES.map((shape, index) => ({ id: `shape-${shape}`, label: shape, x: index + 0.5, y: index + 0.25, shape })),
      ...FRAME_COLORS.map((color, index) => ({
        id: `frame-${color}`, label: color, x: index, y: index, kind: 'frame', color, carry: true, width: 400, height: 260,
      })),
      { id: 'note', label: '笔记', x: 0, y: 0, kind: 'note', content: '正文' },
      { id: 'file', label: 'a.txt', x: 0, y: 0, kind: 'file', fileName: 'a.txt', mime: 'text/plain' },
      { id: 'link', label: '站点', x: 0, y: 0, kind: 'link', href: 'https://example.com' },
    ]
    const edges = EDGE_KINDS.map(edgeKind => ({
      id: `edge-${edgeKind}`, source: 'shape-card', target: 'shape-process', edgeKind, label: '流向',
    }))
    expect(() => parseGraphJson(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes, edges }))).not.toThrow()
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
  ])('拒绝节点字段 %s 的越界值', (_label, patch) => {
    expect(() => parseGraphJson(docWithNode(patch))).toThrow(/节点 "b"/)
  })

  it('允许空字符串与 http/https 节点的 href', () => {
    expect(() => parseGraphJson(docWithNode({ kind: 'link', href: '' }))).not.toThrow()
    expect(() => parseGraphJson(docWithNode({ kind: 'link', href: 'http://localhost:3000/a' }))).not.toThrow()
    expect(() => parseGraphJson(docWithNode({ kind: 'link', href: '  https://example.com/docs?q=1  ' }))).not.toThrow()
  })

  it.each([
    ['edgeKind', { edgeKind: 'flow' }],
    ['label', { label: 5 }],
  ])('拒绝边字段 %s 的越界值', (_label, patch) => {
    expect(() => parseGraphJson(docWithEdge(patch))).toThrow(/边 "e"/)
  })

  it('拒绝非有限坐标', () => {
    const infinite = '{"format":"avenlo-graph","version":1,"nodes":[{"id":"a","label":"A","x":1e999,"y":0}],"edges":[]}'
    expect(() => parseGraphJson(infinite)).toThrow(/有限数字/)
  })

  it('拒绝重复节点 id 与重复边 id', () => {
    const duplicateNodes = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }, { id: 'a', label: 'A2', x: 1, y: 1 }],
      edges: [],
    })
    expect(() => parseGraphJson(duplicateNodes)).toThrow(/节点 id "a" 重复/)

    const duplicateEdges = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }, { id: 'b', label: 'B', x: 1, y: 1 }],
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e1', source: 'b', target: 'a' },
      ],
    })
    expect(() => parseGraphJson(duplicateEdges)).toThrow(/边 id "e1" 重复/)
  })

  it('保留节点与边上的未知字段', () => {
    const graph = parseGraphJson(JSON.stringify({
      format: 'avenlo-graph', version: 1, author: 'alice',
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0, owner: 'ops', nested: { deep: [1, 2] } }],
      edges: [{ id: 'e', source: 'a', target: 'a', weight: 3 }],
    }))
    expect(graph.format).toBe('avenlo-graph')
    expect(graph.extra).toEqual({ author: 'alice' })
    expect(graph.nodes[0]).toMatchObject({ owner: 'ops', nested: { deep: [1, 2] } })
    expect(graph.edges[0]).toMatchObject({ weight: 3 })
  })

  it('在空图上同样保留顶层未知字段并导出共享枚举常量', () => {
    expect(MATERIAL_KINDS).toEqual(['note', 'file', 'link'])
    expect(NODE_KINDS).toEqual(['frame', 'note', 'file', 'link'])
    const graph = parseGraphJson('{"format":"avenlo-graph","version":1,"author":"alice","__proto__":{"role":"custom"},"nodes":[],"edges":[]}')
    expect(graph.nodes).toEqual([])
    expect(graph.edges).toEqual([])
    expect(graph.extra?.author).toBe('alice')
    expect(Object.prototype.hasOwnProperty.call(graph.extra, '__proto__')).toBe(true)
  })

  it('校验顶层 graphType、节点 sources、certainty 与 Frame collapsed 字段', () => {
    expect(GRAPH_TYPES).toEqual([
      'knowledge', 'architecture', 'exploration', 'practice', 'project', 'dialogue', 'general',
    ])
    expect(GRAPH_SOURCE_KINDS).toEqual(['file', 'kb', 'url', 'session'])
    expect(NODE_CERTAINTIES).toEqual(['verified', 'inferred', 'uncertain'])

    for (const graphType of GRAPH_TYPES) {
      const parsed = parseGraphJson(JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        graphType,
        nodes: [
          { id: 'f1', label: '分组', x: 0, y: 0, kind: 'frame', collapsed: true },
          {
            id: 'n1', label: '节点', x: 20, y: 40,
            certainty: 'verified',
            sources: [
              { kind: 'file', label: '入口文件', path: 'src/index.ts', line: 12 },
              { kind: 'kb', label: '设计手册', path: 'docs/spec.pdf', page: 3 },
              { kind: 'url', label: '官方文档', href: 'https://example.com/spec' },
              { kind: 'session', label: '当前对话结论' },
            ],
          },
        ],
        edges: [],
      }))
      expect(parsed.graphType).toBe(graphType)
    }

    expect(() => parseGraphJson(JSON.stringify({ ...valid, graphType: 'mindmap' }))).toThrow(/graphType/)
    expect(() => parseGraphJson(docWithNode({ certainty: 'guessed' }))).toThrow(/certainty/)
    expect(() => parseGraphJson(docWithNode({ kind: 'frame', collapsed: 'yes' }))).toThrow(/collapsed/)
    expect(() => parseGraphJson(docWithNode({ sources: 'src/a.ts' }))).toThrow(/sources/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'file', label: '' }] }))).toThrow(/label/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'other', label: 'x' }] }))).toThrow(/kind/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'url', label: 'x', href: 'javascript:alert(1)' }] }))).toThrow(/href/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'file', label: 'x', path: '../escape.ts' }] }))).toThrow(/path/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'file', label: 'x', path: '/etc/passwd' }] }))).toThrow(/path/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'file', label: 'x', path: 'C:\\Windows\\win.ini' }] }))).toThrow(/path/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'file', label: 'x', path: 'src/a.ts', line: 0 }] }))).toThrow(/line/)
    expect(() => parseGraphJson(docWithNode({ sources: [{ kind: 'kb', label: 'x', path: 'a.pdf', page: 1.5 }] }))).toThrow(/page/)

    expect(isSafeRelativeSourcePath('packages/avenlo/graph/src/tools.ts')).toBe(true)
    expect(isSafeRelativeSourcePath('a/../b.ts')).toBe(false)
    expect(isSafeRelativeSourcePath('javascript:alert(1)')).toBe(false)
  })
})

describe('resolveInside', () => {
  const cwd = resolve(process.cwd(), 'graph-cwd')

  it('解析 cwd 内的相对路径', () => {
    expect(resolveInside(cwd, join('maps', 'a.graph.json'))).toBe(resolve(cwd, 'maps', 'a.graph.json'))
  })

  it('允许 cwd 内的绝对路径', () => {
    const inside = resolve(cwd, 'a.graph.json')
    expect(resolveInside(cwd, inside)).toBe(inside)
  })

  it('拒绝 .. 越界', () => {
    expect(() => resolveInside(cwd, '../outside.graph.json')).toThrow(/超出/)
  })

  it('拒绝 cwd 外的绝对路径', () => {
    expect(() => resolveInside(cwd, resolve(cwd, '..', 'outside.graph.json'))).toThrow(/超出/)
  })
})
