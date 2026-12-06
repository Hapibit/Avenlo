import { describe, expect, it } from 'vitest'
import {
  buildGraphExportArtifact,
  buildGraphExportFilename,
  exportGraphToMarkdown,
  exportGraphToMermaid,
  exportGraphToSvg,
  isGraphExportEmpty,
  type GraphExportDocument,
  type GraphExportFormat,
} from '../src/client/graph-export.ts'
import type { GraphFile } from '../src/client/graph.ts'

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
    expect(isGraphExportEmpty(emptyDoc)).toBe(true)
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
    expect(lightSvg).toContain('fill="#F8FAFC"')
    expect(darkSvg).toContain('fill="#0F172A"')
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
    expect(buildGraphExportFilename('CON', 'markdown')).toBe('CON-graph.md')
    expect(buildGraphExportFilename('nul', 'svg')).toBe('nul-graph.svg')
    expect(buildGraphExportFilename('com1.txt', 'mermaid')).toBe('com1.txt-graph.mmd')
    expect(buildGraphExportFilename('LPT9', 'svg')).toBe('LPT9-graph.svg')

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
})
