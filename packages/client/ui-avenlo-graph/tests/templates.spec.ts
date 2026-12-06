import { describe, expect, it } from 'vitest'
import { parseGraphJson } from '@deepseek-ai/dsh-avenlo-graph/src/graph-file.ts'
import { parseGraph } from '../src/client/graph.ts'
import { DIAGRAM_TEMPLATES, LAYERED_DIAGRAM_TEMPLATES, templateGraph } from '../src/client/templates.ts'

describe('diagram templates', () => {
  it('round-trips every template through the file parser', () => {
    for (const id of DIAGRAM_TEMPLATES) {
      const graph = templateGraph(id)
      expect(parseGraph(JSON.stringify(graph))).not.toBeNull()
      for (const edge of graph.edges) {
        expect(graph.nodes.some(node => node.id === edge.source)).toBe(true)
        expect(graph.nodes.some(node => node.id === edge.target)).toBe(true)
      }
    }
  })

  it('gives each template its defining shapes', () => {
    expect(templateGraph('sequence').nodes[0]?.shape).toBe('sequence')
    expect(templateGraph('class').nodes.map(node => node.shape)).toEqual(['class', 'class', 'class'])
    expect(templateGraph('er').nodes.every(node => node.shape === 'entity')).toBe(true)
    expect(templateGraph('usecase').nodes.filter(node => node.shape === 'actor')).toHaveLength(2)
    expect(templateGraph('component').nodes.some(node => node.shape === 'database')).toBe(true)
    expect(templateGraph('deployment').nodes.some(node => node.shape === 'server')).toBe(true)
    expect(templateGraph('deployment').nodes.some(node => node.shape === 'cloud')).toBe(true)
    expect(templateGraph('state').nodes.filter(node => node.shape === 'startend')).toHaveLength(2)
    expect(templateGraph('flow').nodes.some(node => node.shape === 'decision')).toBe(true)
  })

  it('keeps the sequence template editable by the structured editor', () => {
    const seq = templateGraph('sequence').nodes[0]
    expect(seq?.participants?.length).toBeGreaterThan(1)
    expect(seq?.messages?.every(line => line.includes('->'))).toBe(true)
  })

  it('keeps every starter layout compact enough for the narrow side pane', () => {
    for (const id of DIAGRAM_TEMPLATES) {
      const xs = templateGraph(id).nodes.map(node => node.x)
      const ys = templateGraph(id).nodes.map(node => node.y)
      expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(700)
      expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(700)
    }
  })

  it('provides all 6 layered product templates with graphType, frame regions, sources, and certainty valid on Host too', () => {
    expect(LAYERED_DIAGRAM_TEMPLATES).toEqual([
      'knowledge', 'architecture', 'exploration', 'practice', 'project', 'dialogue',
    ])
    for (const id of LAYERED_DIAGRAM_TEMPLATES) {
      const graph = templateGraph(id)
      expect(graph.graphType).toBe(id)
      expect(graph.nodes.some(node => node.kind === 'frame')).toBe(true)
      expect(graph.nodes.some(node => (node.sources?.length ?? 0) > 0)).toBe(true)
      expect(graph.nodes.some(node => node.certainty !== undefined)).toBe(true)
      expect(() => parseGraphJson(JSON.stringify(graph))).not.toThrow()
    }

    const knowledge = templateGraph('knowledge')
    const layerCore = knowledge.nodes.find(n => n.id === 'layer-core')!
    const kConcept = knowledge.nodes.find(n => n.id === 'k-concept')!
    const kImage = knowledge.nodes.find(n => n.id === 'k-image')!
    expect(kConcept.x + 340 + 20).toBeLessThanOrEqual(kImage.x)
    expect(kImage.x + 340).toBeLessThanOrEqual(layerCore.x + (layerCore.width ?? 0))
  })
})
