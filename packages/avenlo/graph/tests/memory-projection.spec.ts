import { describe, expect, it } from 'vitest'
import { parseGraphJson } from '../src/graph-file.ts'
import { projectMemoriesToGraph, type MemoryProjectionEntryDto } from '../src/index.ts'

function boxesOverlap(
  a: { readonly x: number; readonly y: number; readonly width?: number | undefined; readonly height?: number | undefined },
  b: { readonly x: number; readonly y: number; readonly width?: number | undefined; readonly height?: number | undefined },
): boolean {
  const aw = a.width ?? 220
  const ah = a.height ?? 110
  const bw = b.width ?? 220
  const bh = b.height ?? 110
  return a.x < b.x + bw && a.x + aw > b.x && a.y < b.y + bh && a.y + ah > b.y
}

describe('projectMemoriesToGraph', () => {
  it('emits valid compound scene/topic frames, freshness/trust visual metadata, and pruned relation edges', () => {
    const entries: readonly MemoryProjectionEntryDto[] = [
      {
        id: 'mem-1',
        text: 'User prefers Scheme A hairline borders with zero backdrop blur on scroll cards.',
        scene: 'Design System',
        topic: 'Tokens',
        tags: ['ui', 'scheme-a'],
        trustTier: 'verified',
        stale: false,
        updatedAt: 1700000000000,
        sourceLabel: 'DESIGN.md',
        relations: [
          { targetId: 'mem-2', label: 'guides', kind: 'dependency' },
          { targetId: 'mem-1', label: 'self-loop-ignored' },
          { targetId: 'missing-id', label: 'dangling-ignored' },
        ],
      },
      {
        id: 'mem-2',
        text: 'Avoid adding heavy shadow stacks inside PetOrganizerPreviewCard; keep tabular numbers crisp.',
        scene: 'Design System',
        topic: 'Components',
        tags: ['pet-ui'],
        trustTier: 'high',
        stale: false,
      },
      {
        id: 'mem-3',
        text: 'Legacy polling loop fallback might be outdated after event-driven sync shipped.',
        scene: 'Architecture',
        topic: 'Sync',
        trustTier: 'low',
        stale: true,
        relations: [{ targetId: 'mem-1', label: 'replaced by', kind: 'association' }],
      },
    ]

    const doc = projectMemoriesToGraph(entries, { name: 'Workspace Memory Map' })
    expect(doc.format).toBe('avenlo-graph')
    expect(doc.version).toBe(1)
    expect(doc.name).toBe('Workspace Memory Map')
    expect(doc.graphType).toBe('knowledge')

    const parsed = parseGraphJson(JSON.stringify(doc))
    expect(parsed.nodes.length).toBe(doc.nodes.length)
    expect(parsed.edges).toHaveLength(2)

    const frames = doc.nodes.filter(node => node.kind === 'frame')
    // Design System has 2 distinct topics -> 1 scene frame + 2 topic sub-frames; Architecture has 1 topic -> 1 combined frame.
    expect(frames).toHaveLength(4)

    const m1 = doc.nodes.find(node => node.id === 'mem-1')
    const m2 = doc.nodes.find(node => node.id === 'mem-2')
    const m3 = doc.nodes.find(node => node.id === 'mem-3')
    expect(m1?.certainty).toBe('verified')
    expect(m1?.label.length).toBeLessThanOrEqual(36)
    expect(m1?.memoryMeta).toMatchObject({
      memoryId: 'mem-1',
      scene: 'Design System',
      topic: 'Tokens',
      freshness: 'fresh',
      stale: false,
      trustTier: 'verified',
    })
    expect(m1?.sources).toEqual([{ kind: 'session', label: 'DESIGN.md' }])
    expect(m2?.parentId).not.toBe(m1?.parentId)
    expect(m3?.certainty).toBe('uncertain')
    expect(m3?.memoryMeta).toMatchObject({ freshness: 'stale', stale: true, trustTier: 'low' })

    const cards = doc.nodes.filter(node => node.kind !== 'frame')
    expect(cards).toHaveLength(3)
    for (let i = 0; i < cards.length; i += 1) {
      for (let j = i + 1; j < cards.length; j += 1) {
        expect(boxesOverlap(cards[i]!, cards[j]!)).toBe(false)
      }
    }
  })

  it('produces deterministic layout coordinates and avoids ID collisions with synthetic frame IDs', () => {
    const entries: readonly MemoryProjectionEntryDto[] = [
      { id: 'frame:scene:0', text: 'Entry literally named like a frame prefix', scene: 'EdgeCases', relations: [{ targetId: 'm2', label: 'relates' }] },
      { id: 'm2', text: 'Second node connected across topics', scene: 'EdgeCases' },
    ]
    const first = projectMemoriesToGraph(entries)
    const second = projectMemoriesToGraph(entries)
    expect(first).toEqual(second)
    expect(new Set(first.nodes.map(node => node.id)).size).toBe(first.nodes.length)
  })

  it('handles empty arrays and bounds oversized inputs safely', () => {
    const emptyDoc = projectMemoriesToGraph([])
    expect(emptyDoc.nodes).toEqual([])
    expect(emptyDoc.edges).toEqual([])
    expect(() => parseGraphJson(JSON.stringify(emptyDoc))).not.toThrow()

    const hugeEntries: MemoryProjectionEntryDto[] = Array.from({ length: 260 }, (_, idx) => ({
      id: `mem-${String(idx)}`,
      text: `Memory entry number ${String(idx)} describing subsystem behavior in detail`,
      scene: `Scene-${String(idx % 4)}`,
      topic: `Topic-${String(idx % 3)}`,
      relations: idx > 0 ? [{ targetId: `mem-${String(idx - 1)}`, label: 'follows' }] : [],
    }))

    const bounded = projectMemoriesToGraph(hugeEntries)
    const cards = bounded.nodes.filter(node => node.kind !== 'frame')
    expect(cards).toHaveLength(200)
    for (const node of bounded.nodes) {
      expect(Number.isFinite(node.x)).toBe(true)
      expect(Number.isFinite(node.y)).toBe(true)
    }
    expect(() => parseGraphJson(JSON.stringify(bounded))).not.toThrow()
  })
})
