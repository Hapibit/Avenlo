import { describe, expect, it } from 'vitest'
import type { GraphNode } from '../src/client/graph.ts'
import { searchGraph } from '../src/client/search.ts'

const makeNode = (id: string, label: string, description?: string): GraphNode => ({
  id,
  type: 'graph',
  position: { x: 0, y: 0 },
  data: { label, ...(description === undefined ? {} : { description }) },
})

describe('searchGraph', () => {
  it('matches case-insensitively', () => {
    const nodes = [makeNode('a', 'Memory Plan'), makeNode('b', 'Other')]

    expect(searchGraph(nodes, 'MEMORY')).toEqual([{ nodeId: 'a', field: 'label' }])
    expect(searchGraph(nodes, 'plan')).toEqual([{ nodeId: 'a', field: 'label' }])
  })

  it('trims surrounding whitespace from the query', () => {
    const nodes = [makeNode('a', 'Memory Plan')]

    expect(searchGraph(nodes, '  plan  ')).toEqual([{ nodeId: 'a', field: 'label' }])
  })

  it('returns no hits for an empty or whitespace-only query', () => {
    const nodes = [makeNode('a', 'Memory Plan')]

    expect(searchGraph(nodes, '')).toEqual([])
    expect(searchGraph(nodes, '   ')).toEqual([])
  })

  it('prefers the label when label and description both match', () => {
    const nodes = [makeNode('a', 'Memory Plan', 'The memory keeps growing')]

    expect(searchGraph(nodes, 'memory')).toEqual([{ nodeId: 'a', field: 'label' }])
  })

  it('matches descriptions when the label does not match', () => {
    const nodes = [makeNode('a', 'Storage', 'The memory keeps growing')]

    expect(searchGraph(nodes, 'MEMORY')).toEqual([{ nodeId: 'a', field: 'description' }])
  })

  it('returns no hits when nothing matches', () => {
    const nodes = [
      makeNode('a', 'Memory Plan'),
      makeNode('b', 'Storage', 'Notebook of ideas'),
    ]

    expect(searchGraph(nodes, 'graph')).toEqual([])
  })

  it('keeps hits in node array order and repeats deterministically', () => {
    const nodes = [
      makeNode('a', 'Alpha note'),
      makeNode('b', 'Beta'),
      makeNode('c', 'Gamma note', 'second note details'),
    ]

    const first = searchGraph(nodes, 'note')
    expect(first).toEqual([
      { nodeId: 'a', field: 'label' },
      { nodeId: 'c', field: 'label' },
    ])
    expect(searchGraph(nodes, 'note')).toEqual(first)
  })
})
