import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { layoutCompoundGraph } from '../src/compound-layout.ts'
import { prepareGraphObjectWrite } from '../src/graph-file.ts'
import { resolveCanonicalInside } from '../src/tools.ts'

describe('Pass 3 graph root-cause fixes', () => {
  let cwd = ''

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-p3-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('expands nested frames bottom-up even when parent appears before child in nodes array', () => {
    const result = prepareGraphObjectWrite({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'outer', label: 'Outer Frame', kind: 'frame', x: 0, y: 0, width: 300, height: 200 },
        { id: 'inner', label: 'Inner Frame', kind: 'frame', parentId: 'outer', x: 40, y: 60, width: 200, height: 120 },
        { id: 'leaf', label: 'Far Leaf', parentId: 'inner', x: 800, y: 600, width: 140, height: 60 },
        { id: 'collapsed_child', label: 'Collapsed Child', kind: 'frame', parentId: 'outer', collapsed: true, x: 50, y: 80, width: 180, height: 90 },
        { id: 'hidden_far', label: 'Hidden Far', parentId: 'collapsed_child', x: 2000, y: 2000, width: 100, height: 50 },
      ],
      edges: [],
    })

    const byId = new Map<string, Record<string, unknown>>()
    for (const node of result.graph.nodes) {
      if (typeof node === 'object' && node !== null && 'id' in node && typeof node.id === 'string') {
        byId.set(node.id, node)
      }
    }

    const outer = byId.get('outer')
    const inner = byId.get('inner')
    const collapsedChild = byId.get('collapsed_child')
    expect(outer).toBeDefined()
    expect(inner).toBeDefined()
    expect(collapsedChild).toBeDefined()

    const innerRight = Number(inner?.x) + Number(inner?.width)
    const innerBottom = Number(inner?.y) + Number(inner?.height)
    const outerRight = Number(outer?.x) + Number(outer?.width)
    const outerBottom = Number(outer?.y) + Number(outer?.height)

    // Inner expands past leaf (800 + 140 + 44 = 984, 600 + 60 + 44 = 704).
    expect(innerRight).toBeGreaterThanOrEqual(984)
    expect(innerBottom).toBeGreaterThanOrEqual(704)
    // Outer expands past the expanded inner frame plus outer padding (44).
    expect(outerRight).toBeGreaterThanOrEqual(innerRight + 44)
    expect(outerBottom).toBeGreaterThanOrEqual(innerBottom + 44)
    // Collapsed child stays unexpanded.
    expect(collapsedChild?.width).toBe(180)
    expect(collapsedChild?.height).toBe(90)
  })

  it('rejects Windows reserved device names in resolveCanonicalInside while allowing safe paths', async () => {
    const reservedPaths = [
      'CON.graph.json',
      'subdir/nul.json',
      'PRN.graph.json',
      'com1.graph.json',
      'LPT².json',
      'conin$.json',
      'conout$.json',
      'aux .graph.json',
      'safe/../CON.graph.json',
    ]
    for (const target of reservedPaths) {
      await expect(resolveCanonicalInside(cwd, target)).rejects.toThrow(/Windows 保留设备名/)
    }

    const safeResolved = await resolveCanonicalInside(cwd, 'safe/../ok.graph.json')
    expect(safeResolved.endsWith('ok.graph.json')).toBe(true)
  })

  it('never emits NaN coordinates for children of a collapsed frame', () => {
    const laidOut = layoutCompoundGraph({
      nodes: [
        { id: 'f_col', kind: 'frame', collapsed: true, x: 100, y: 200, width: 240, height: 140 },
        { id: 'm_nan', parentId: 'f_col', x: Number.NaN, y: Number.POSITIVE_INFINITY },
        { id: 'm_ok', parentId: 'f_col', x: 130, y: 240 },
      ],
      edges: [],
    })

    for (const item of laidOut) {
      expect(Number.isFinite(item.x)).toBe(true)
      expect(Number.isFinite(item.y)).toBe(true)
    }
  })
})
