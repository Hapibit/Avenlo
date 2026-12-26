import { describe, expect, it } from 'vitest'
import {
  buildGraphExportArtifact,
  buildGraphExportFilename,
  buildGraphSvgString,
  exportGraphToMarkdown,
  exportGraphToMermaid,
  exportGraphToSvg,
  type GraphExportDocument,
  type GraphExportFormat,
} from '../src/client/graph-export.ts'
import type { AnyGraphNode, GraphEdge, GraphFile } from '../src/client/graph.ts'

const layeredDoc: GraphFile = {
  format: 'avenlo-graph',
  version: 1,
  name: 'Docker Engine 架构',
  graphType: 'architecture',
  nodes: [
    {
      id: 'frame-client',
      kind: 'frame',
      label: '客户端层',
      x: 0,
      y: 0,
      width: 420,
      height: 220,
      color: 'sky',
    },
    {
      id: 'frame-sub',
      kind: 'frame',
      parentId: 'frame-client',
      label: 'CLI 子域',
      x: 20,
      y: 44,
      width: 240,
      height: 150,
      color: 'violet',
    },
    {
      id: 'cli',
      parentId: 'frame-sub',
      label: 'docker CLI',
      description: '解析命令并发送 HTTP/Unix Socket 请求',
      x: 40,
      y: 80,
    },
    {
      id: 'frame-daemon',
      kind: 'frame',
      label: '守护进程层',
      x: 500,
      y: 0,
      width: 360,
      height: 240,
      color: 'green',
    },
    {
      id: 'dockerd',
      label: 'dockerd',
      description: '管理镜像与容器生命周期\n向下调用 containerd',
      x: 540,
      y: 70,
    },
    {
      id: 'note-1',
      kind: 'note',
      label: '关键备忘',
      content: '仅限本机离线导出，不依赖外链',
      x: 120,
      y: 340,
    },
  ],
  edges: [
    { id: 'e1', source: 'cli', target: 'dockerd', label: 'REST API' },
    { id: 'e2', source: 'dockerd', target: 'note-1', edgeKind: 'dependency' },
  ],
}

describe('graph-export domain module', () => {
  it('exports Markdown outline grouped by explicit & geometrically contained frames plus ungrouped nodes and relations', () => {
    const md = exportGraphToMarkdown(layeredDoc)

    expect(md).toContain('# Docker Engine 架构')
    expect(md).toContain('## 客户端层')
    expect(md).toContain('### CLI 子域')
    expect(md).toContain('- **docker CLI**: 解析命令并发送 HTTP/Unix Socket 请求')
    // dockerd has no parentId, so it must be grouped into frame-daemon by geometric containment.
    const daemonIdx = md.indexOf('## 守护进程层')
    const dockerdIdx = md.indexOf('- **dockerd**')
    const ungroupedIdx = md.indexOf('## 未分组 / Ungrouped')
    expect(daemonIdx).toBeGreaterThan(-1)
    expect(dockerdIdx).toBeGreaterThan(daemonIdx)
    expect(ungroupedIdx).toBeGreaterThan(dockerdIdx)
    expect(md).toContain('  管理镜像与容器生命周期\n  向下调用 containerd')
    expect(md).toContain('- **关键备忘**: 仅限本机离线导出，不依赖外链')
    expect(md).toContain('## 关系 / Relations')
    expect(md).toContain('- docker CLI --[REST API]--> dockerd')
    expect(md).toContain('- dockerd --> 关键备忘')
  })

  it('omits the ungrouped subheading when a graph has no frames and handles empty graphs cleanly', () => {
    const flatDoc: GraphExportDocument = {
      name: 'Simple Flow',
      nodes: [
        { id: 'a', label: 'Step A', description: 'First step', x: 0, y: 0 },
        { id: 'b', label: 'Step B', x: 260, y: 0 },
      ],
      edges: [],
    }
    const md = exportGraphToMarkdown(flatDoc)
    expect(md).toBe('# Simple Flow\n\n- **Step A**: First step\n- **Step B**\n')

    const emptyDoc: GraphExportDocument = { nodes: [], edges: [] }
    expect(exportGraphToMarkdown(emptyDoc)).toBe('# Untitled Graph\n')
  })

  it('exports Mermaid flowchart TD with sanitized node IDs, subgraphs, and strict label/edge escaping', () => {
    const trickyDoc: GraphExportDocument = {
      name: 'Escaping Test',
      nodes: [
        {
          id: 'frame with spaces & [1]',
          kind: 'frame',
          label: 'Group "Alpha" [Core] <v1>',
          x: 0,
          y: 0,
          width: 400,
          height: 220,
        },
        {
          id: 'node:weird/id',
          parentId: 'frame with spaces & [1]',
          label: 'Parse [JSON] & "Quotes"\nLine 2 (beta) | {ok}',
          x: 20,
          y: 60,
        },
        {
          id: 'target#id',
          label: '<script>alert("x")</script>',
          x: 480,
          y: 60,
        },
      ],
      edges: [
        {
          id: 'e-tricky',
          source: 'node:weird/id',
          target: 'target#id',
          label: 'emit | [raw] "val" <tag>',
        },
        {
          id: 'e-dangling',
          source: 'missing-src',
          target: 'target#id',
          label: 'ignored',
        },
      ],
    }

    const mmd = exportGraphToMermaid(trickyDoc)
    expect(mmd.startsWith('flowchart TD\n')).toBe(true)
    expect(mmd).toContain('subgraph sg0["Group &quot;Alpha&quot; &#91;Core&#93; &lt;v1&gt;"]')
    expect(mmd).toContain('n0["Parse &#91;JSON&#93; &amp; &quot;Quotes&quot;<br/>Line 2 &#40;beta&#41; &#124; &#123;ok&#125;"]')
    expect(mmd).toContain('n1["&lt;script&gt;alert&#40;&quot;x&quot;&#41;&lt;/script&gt;"]')
    expect(mmd).toContain('n0 -->|emit &#124; &#91;raw&#93; &quot;val&quot; &lt;tag&gt;| n1')
    // Raw unescaped brackets/quotes/pipes/script tags must never leak into Mermaid syntax.
    expect(mmd).not.toContain('frame with spaces')
    expect(mmd).not.toContain('node:weird/id')
    expect(mmd).not.toContain('<script>')
    expect(mmd).not.toContain('missing-src')

    expect(exportGraphToMermaid({ nodes: [], edges: [] })).toBe('flowchart TD\n')
  })

  it('exports standalone offline SVG with accurate bounding box, light/dark themes, XML escaping, and zero external URLs', () => {
    const xssDoc: GraphExportDocument = {
      name: 'Title & <script>"alert"</script>',
      nodes: [
        {
          id: 'f1',
          kind: 'frame',
          label: 'Zone <A> & "B"',
          x: -120,
          y: -80,
          width: 400,
          height: 240,
          color: 'amber',
        },
        {
          id: 'n1',
          parentId: 'f1',
          label: 'Node <1> & "One"',
          description: 'Body with <img src=x onerror=1> & quotes \'single\'',
          x: -80,
          y: -20,
          width: 240,
          height: 100,
        },
        {
          id: 'n2',
          label: 'Node 2',
          description: 'Target card summary',
          x: 340,
          y: 220,
          width: 220,
          height: 96,
        },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2', label: 'A & B < C' },
        { id: 'e-self', source: 'n2', target: 'n2', label: 'retry' },
      ],
    }

    const lightSvg = exportGraphToSvg(xssDoc, { theme: 'light' })
    const darkSvg = exportGraphToSvg(xssDoc, { theme: 'dark' })

    expect(lightSvg).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(lightSvg).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
    expect(lightSvg).toContain('marker-end="url(#avenlo-graph-arrow)"')
    expect(lightSvg).toContain('<marker id="avenlo-graph-arrow"')
    // Bounding box spans x: [-120, 560], y: [-80, 316] with default padding 48 => viewBox "-168 -128 776 492"
    expect(lightSvg).toContain('viewBox="-168 -128 776 492"')
    // Strict XML escaping prevents raw markup/script injection
    expect(lightSvg).not.toContain('<script>')
    expect(lightSvg).not.toContain('<img ')
    expect(lightSvg).toContain('&lt;script&gt;&quot;alert&quot;&lt;/script&gt;')
    expect(lightSvg).toContain('A &amp; B &lt; C')
    // Zero external URLs or font imports (only XML namespace URI is permitted)
    const strippedXmlns = lightSvg.replace('xmlns="http://www.w3.org/2000/svg"', '')
    expect(strippedXmlns).not.toMatch(/https?:\/\//i)
    expect(strippedXmlns).not.toContain('@import')
    // Distinct light vs dark backgrounds
    expect(lightSvg).toContain('fill="#F5F6F8"')
    expect(darkSvg).toContain('fill="#161618"')
  })

  it('handles empty graphs and non-finite coordinates without producing NaN viewBox values in SVG', () => {
    const emptySvg = exportGraphToSvg({ nodes: [], edges: [] })
    expect(emptySvg).toContain('viewBox="0 0 480 280"')
    expect(emptySvg).not.toContain('NaN')
    expect(emptySvg).not.toContain('Infinity')

    const brokenCoordDoc: GraphExportDocument = {
      nodes: [
        { id: 'bad', label: 'Broken Coords', x: Number.NaN, y: Number.POSITIVE_INFINITY, width: -5, height: Number.NaN },
      ],
      edges: [],
    }
    const safeSvg = exportGraphToSvg(brokenCoordDoc)
    expect(safeSvg).not.toContain('NaN')
    expect(safeSvg).not.toContain('Infinity')
    expect(safeSvg).toMatch(/viewBox="-?\d+ -?\d+ \d+ \d+"/)
  })

  it('sanitizes Windows-illegal characters, control chars, trailing dots/spaces, and reserved names in filenames', () => {
    expect(buildGraphExportFilename('API: Auth/Flow <v2>*?"|', 'markdown')).toBe('API-Auth-Flow-v2.md')
    expect(buildGraphExportFilename('design\u0000\u001f\u007fnotes...   ', 'svg')).toBe('design-notes.svg')
    expect(buildGraphExportFilename('...   ', 'mermaid')).toBe('avenlo-graph.mmd')
    expect(buildGraphExportFilename(undefined, 'svg')).toBe('avenlo-graph.svg')

    // Windows reserved device basenames must be neutralized across all extensions
    expect(buildGraphExportFilename('CON', 'markdown')).toBe('graph-CON.md')
    expect(buildGraphExportFilename('nul', 'svg')).toBe('graph-nul.svg')
    expect(buildGraphExportFilename('com1.txt', 'mermaid')).toBe('graph-com1.txt.mmd')
    expect(buildGraphExportFilename('LPT9', 'svg')).toBe('graph-LPT9.svg')
    expect(buildGraphExportFilename('CON.txt', 'svg')).toBe('graph-CON.txt.svg')
    expect(buildGraphExportFilename('NUL.foo', 'svg')).toBe('graph-NUL.foo.svg')
    expect(buildGraphExportFilename('COM1.bar', 'svg')).toBe('graph-COM1.bar.svg')
    expect(buildGraphExportFilename('COM¹', 'svg')).toBe('graph-COM¹.svg')
    expect(buildGraphExportFilename('LPT².txt', 'svg')).toBe('graph-LPT².txt.svg')
    expect(buildGraphExportFilename('COM1\u200b', 'svg')).toBe('graph-COM1.svg')
    expect(buildGraphExportFilename('\u202eNUL', 'svg')).toBe('graph-NUL.svg')
    expect(buildGraphExportFilename('report.md\u200b', 'markdown')).toBe('report.md')
    expect(buildGraphExportFilename('a\u0085b\u009Bc', 'markdown')).toBe('abc.md')

    // Existing graph/export suffixes are stripped before appending the target extension
    expect(buildGraphExportFilename('system-architecture.graph.json', 'markdown')).toBe('system-architecture.md')
    expect(buildGraphExportFilename('diagram.svg', 'svg')).toBe('diagram.svg')

    // Preserves CJK titles and caps overly long titles cleanly
    expect(buildGraphExportFilename('分布式架构图', 'svg')).toBe('分布式架构图.svg')
    const formats: readonly GraphExportFormat[] = ['markdown', 'mermaid', 'svg']
    for (const format of formats) {
      const artifact = buildGraphExportArtifact(layeredDoc, format)
      expect(artifact.format).toBe(format)
      expect(artifact.filename.endsWith(artifact.extension)).toBe(true)
      expect(artifact.content.length).toBeGreaterThan(0)
    }
  })

  it('preserves node sources footnotes and childGraph / parentGraph hierarchy losslessly in Markdown and Mermaid exports', () => {
    const richDoc: GraphExportDocument = {
      name: '分布式存储总览',
      parentGraph: '.avenlo/graphs/root.graph.json',
      parentNodeId: 'storage-root',
      nodes: [
        {
          id: 'frame-engine',
          kind: 'frame',
          label: '存储引擎层',
          childGraph: '.avenlo/graphs/engine-overview.graph.json',
          x: 0,
          y: 0,
          width: 420,
          height: 220,
          color: 'sky',
        },
        {
          id: 'wal',
          parentId: 'frame-engine',
          label: '预写日志 WAL',
          description: '顺序追加写盘保证崩溃恢复',
          childGraph: '.avenlo/graphs/wal-detail.graph.json',
          sources: [
            { kind: 'kb', label: 'DDIA 第3章', path: 'books/ddia.pdf', page: 76 },
            { kind: 'file', label: 'WAL 实现', path: 'src/wal/writer.ts', line: 42 },
          ],
          x: 30,
          y: 60,
        },
        {
          id: 'compaction',
          label: '后台 Compaction',
          sources: [
            { kind: 'kb', label: 'DDIA 第3章', path: 'books/ddia.pdf', page: 76 },
            { kind: 'url', label: 'RocksDB Wiki', href: 'https://github.com/facebook/rocksdb/wiki' },
          ],
          x: 500,
          y: 60,
        },
      ],
      edges: [
        { id: 'e1', source: 'wal', target: 'compaction', label: '刷盘触发' },
      ],
    }

    const md = exportGraphToMarkdown(richDoc)
    expect(md).toContain('> 上级图 / Parent graph: `.avenlo/graphs/root.graph.json#storage-root`')
    expect(md).toContain('> 子图 / Subgraph: `.avenlo/graphs/engine-overview.graph.json`')
    expect(md).toContain('- **预写日志 WAL** [^1][^2]: 顺序追加写盘保证崩溃恢复')
    expect(md).toContain('  - 子图 / Subgraph: `.avenlo/graphs/wal-detail.graph.json`')
    // Shared source deduplicates to footnote [^1]
    expect(md).toContain('- **后台 Compaction** [^1][^3]')
    expect(md).toContain('## 参考来源 / Sources')
    expect(md).toContain('[^1]: [KB] DDIA 第3章 (`books/ddia.pdf p.76`)')
    expect(md).toContain('[^2]: [FILE] WAL 实现 (`src/wal/writer.ts:42`)')
    expect(md).toContain('[^3]: [URL] [RocksDB Wiki](https://github.com/facebook/rocksdb/wiki)')

    const mmd = exportGraphToMermaid(richDoc)
    expect(mmd).toContain('%% parentGraph: .avenlo/graphs/root.graph.json#storage-root')
    expect(mmd).toContain('subgraph sg0["存储引擎层<br/>↳ .avenlo/graphs/engine-overview.graph.json"]')
    expect(mmd).toContain('n0["预写日志 WAL &#91;^1&#93;&#91;^2&#93;<br/>↳ .avenlo/graphs/wal-detail.graph.json"]')
    expect(mmd).toContain('n1["后台 Compaction &#91;^1&#93;&#91;^3&#93;"]')
    expect(mmd).toContain('%% childGraph: sg0 -> .avenlo/graphs/engine-overview.graph.json')
    expect(mmd).toContain('%% childGraph: n0 -> .avenlo/graphs/wal-detail.graph.json')
    expect(mmd).toContain('%% [^1]: [KB] DDIA 第3章 (books/ddia.pdf p.76)')
    expect(mmd).toContain('%% [^2]: [FILE] WAL 实现 (src/wal/writer.ts:42)')
    expect(mmd).toContain('%% [^3]: [URL] RocksDB Wiki (https://github.com/facebook/rocksdb/wiki)')
  })

  it('builds live canvas SVG with smooth routing, self-loops, hidden filtering, and Windows-safe .png filenames', () => {
    expect(buildGraphExportFilename('API: <Flow>.png', 'png')).toBe('API-Flow.png')
    expect(buildGraphExportFilename('CON', 'png')).toBe('graph-CON.png')

    const rfNodes: AnyGraphNode[] = [
      { id: 'f1', type: 'frame', position: { x: 0, y: 0 }, data: { label: 'Zone', color: 'sky', carry: false } },
      { id: 'n1', type: 'graph', position: { x: 20, y: 40 }, data: { label: 'Start', description: 'Entry' } },
      {
        id: 'n2',
        type: 'material',
        position: { x: 340, y: 40 },
        data: { label: 'Note', material: 'note', content: 'Memo text' },
      },
      { id: 'n-hidden', type: 'graph', position: { x: 900, y: 900 }, hidden: true, data: { label: 'HiddenCard' } },
    ]
    const rfEdges: GraphEdge[] = [
      { id: 'e1', source: 'n1', target: 'n2', label: 'next', data: { kind: 'dependency' } },
      { id: 'e-self', source: 'n1', target: 'n1', label: 'loop' },
      { id: 'e-hidden', source: 'n1', target: 'n-hidden', hidden: true, label: 'HiddenEdge' },
    ]
    const smoothSvg = buildGraphSvgString(rfNodes, rfEdges, { title: 'Live Canvas', routingMode: 'smooth' })
    expect(smoothSvg).toContain('<title>Live Canvas</title>')
    expect(smoothSvg).toContain('Start')
    expect(smoothSvg).toContain('Memo text')
    expect(smoothSvg).toContain('stroke-dasharray="6 4"')
    expect(smoothSvg).toContain('loop')
    expect(smoothSvg).not.toContain('HiddenCard')
    expect(smoothSvg).not.toContain('HiddenEdge')

    const emptyCanvasSvg = buildGraphSvgString([], [])
    expect(emptyCanvasSvg).toContain('viewBox="0 0 480 280"')

    const darkSvg = buildGraphSvgString(rfNodes, rfEdges, { title: 'Live Canvas', theme: 'dark' })
    const lightSvg = buildGraphSvgString(rfNodes, rfEdges, { title: 'Live Canvas', theme: 'light' })
    expect(darkSvg).toContain('fill="#161618"')
    expect(lightSvg).toContain('fill="#F5F6F8"')
  })

  it('escapes brackets and parentheses in Markdown footnote link text and URLs', () => {
    const doc: GraphExportDocument = {
      name: 'Escaped Footnotes',
      nodes: [
        {
          id: 'n1',
          label: 'Node 1',
          x: 0,
          y: 0,
          sources: [
            { kind: 'url', label: 'a]b(c)[d]', href: 'https://example.invalid/p)q(r)[s]' },
          ],
        },
      ],
      edges: [],
    }
    const md = exportGraphToMarkdown(doc)
    expect(md).toContain('[^1]: [URL] [a\\]b\\(c\\)\\[d\\]](https://example.invalid/p%29q%28r%29%5Bs%5D)')
  })

  it('guards FRAME_ACCENT_HEX lookups with Object.hasOwn against prototype keys and unknown colors', () => {
    const protoFrame: AnyGraphNode = {
      id: 'f-proto',
      type: 'frame',
      position: { x: 0, y: 0 },
      data: { label: 'Proto Frame', color: 'gray', carry: false },
    }
    const ctorFrame: AnyGraphNode = {
      id: 'f-ctor',
      type: 'frame',
      position: { x: 300, y: 0 },
      data: { label: 'Ctor Frame', color: 'gray', carry: false },
    }
    Reflect.set(protoFrame.data, 'color', 'toString')
    Reflect.set(ctorFrame.data, 'color', 'constructor')
    const svg = buildGraphSvgString([protoFrame, ctorFrame], [], { title: 'Safe Colors' })
    expect(svg).not.toContain('function toString')
    expect(svg).not.toContain('function Object')
    expect(svg).toContain('fill="#64748B"')
    expect(svg).toContain('stroke="#64748B"')
  })
})
