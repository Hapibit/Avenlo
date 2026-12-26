import { describe, expect, it } from 'vitest'
import { parseGraphJson } from '../src/graph-file.ts'
import { projectMemoriesToGraph, resolveMemoryTrustCertainty, type MemoryProjectionEntryDto } from '../src/memory-projection.ts'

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
        const cardA = cards[i]
        const cardB = cards[j]
        if (cardA !== undefined && cardB !== undefined) {
          expect(boxesOverlap(cardA, cardB)).toBe(false)
        }
      }
    }
  })

  it('natively maps CaMeL trust tiers (T0_OWNER, T1_CONFIRMED, T2_*, T3_UNTRUSTED) to NodeCertainty without collapsing', () => {
    expect(resolveMemoryTrustCertainty('T0_OWNER', false)).toBe('verified')
    expect(resolveMemoryTrustCertainty('T1_CONFIRMED', false)).toBe('verified')
    expect(resolveMemoryTrustCertainty('t0_owner', false)).toBe('verified')
    expect(resolveMemoryTrustCertainty('T2_CONSOLIDATED', false)).toBe('inferred')
    expect(resolveMemoryTrustCertainty('T2_INFERRED', false)).toBe('inferred')
    expect(resolveMemoryTrustCertainty('T2_UNVERIFIED', false)).toBe('uncertain')
    expect(resolveMemoryTrustCertainty('T3_UNTRUSTED', false)).toBe('uncertain')
    expect(resolveMemoryTrustCertainty('t3_untrusted', false)).toBe('uncertain')
    expect(resolveMemoryTrustCertainty('untrusted', false)).toBe('uncertain')
    expect(resolveMemoryTrustCertainty('UNTRUSTED', false)).toBe('uncertain')
    expect(resolveMemoryTrustCertainty('T0_OWNER', true)).toBe('uncertain')

    const projected = projectMemoriesToGraph([
      { id: 'c-owner', text: 'Owner preference fact', trustTier: 'T0_OWNER' },
      { id: 'c-confirmed', text: 'Confirmed project rule', trustTier: 'T1_CONFIRMED' },
      { id: 'c-inferred', text: 'Consolidated background insight', trustTier: 'T2_INFERRED' },
      { id: 'c-t2-unverified', text: 'Unverified consolidation candidate', trustTier: 'T2_UNVERIFIED' },
      { id: 'c-untrusted', text: 'External web snippet', trustTier: 'T3_UNTRUSTED' },
      { id: 'c-bare-untrusted', text: 'Bare untrusted snippet', trustTier: 'untrusted' },
      { id: 'c-stale-owner', text: 'Superseded owner setting', trustTier: 'T0_OWNER', stale: true },
    ])
    const certaintyById = new Map(projected.nodes.map(node => [node.id, node.certainty]))
    expect(certaintyById.get('c-owner')).toBe('verified')
    expect(certaintyById.get('c-confirmed')).toBe('verified')
    expect(certaintyById.get('c-inferred')).toBe('inferred')
    expect(certaintyById.get('c-t2-unverified')).toBe('uncertain')
    expect(certaintyById.get('c-untrusted')).toBe('uncertain')
    expect(certaintyById.get('c-bare-untrusted')).toBe('uncertain')
    expect(certaintyById.get('c-stale-owner')).toBe('uncertain')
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
