import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { describe, expect, it } from 'vitest'
import {
  buildExecutionEdgePath,
  classifyExecutionTool,
  computeKvCacheMetrics,
  EXECUTION_FOLDABLE_NODE_HEIGHT,
  EXECUTION_ROWS_PER_COLUMN,
  foldExecutionCapsuleView,
  foldExecutionGraph,
  layoutExecutionGraph,
  listFoldableAssistantIds,
  parseTokenUsageProjection,
  truncateSafe,
} from '../src/client/execution-graph-model.ts'
import {
  assistantLiveChunk,
  assistantMessage,
  stepStart,
  toolCallEvent,
  toolResultEvent,
  turnStart,
  userMessage,
} from './execution-graph-test-fixtures.client.ts'

describe('Execution Graph pure folding, layout, capsule folding, and KV-Cache metrics', () => {
  it('computes honest KV-Cache hit rate and returns null when billed input is 0', () => {
    const unknownEmpty = computeKvCacheMetrics({
      uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 120,
    })
    expect(unknownEmpty.hitRate).toBeNull()
    expect(unknownEmpty.hitPercentText).toBeNull()
    expect(unknownEmpty.billedInputTokens).toBe(0)

    const unknownMissing = computeKvCacheMetrics(null)
    expect(unknownMissing.hitRate).toBeNull()
    expect(unknownMissing.hitPercentText).toBeNull()

    const normal = computeKvCacheMetrics({
      uncachedInputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 50, outputTokens: 300,
    })
    expect(normal.billedInputTokens).toBe(1000)
    expect(normal.hitRate).toBeCloseTo(0.8, 6)
    expect(normal.hitPercentText).toBe('80')

    // Never falsely round a near-100% partial hit to 100%.
    const nearFull = computeKvCacheMetrics({
      uncachedInputTokens: 1, cacheReadTokens: 9999, cacheWriteTokens: 0, outputTokens: 50,
    })
    expect(nearFull.hitPercentText).toBe('99.9')

    const full = computeKvCacheMetrics({
      uncachedInputTokens: 0, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 50,
    })
    expect(full.hitPercentText).toBe('100')

    expect(parseTokenUsageProjection({ uncachedInputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 5 }))
      .toEqual({ uncachedInputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 5 })
    expect(parseTokenUsageProjection({ uncachedInputTokens: -1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }))
      .toBeNull()
  })

  it('lays out parallel tool calls horizontally on the same row and fans into the next assistant step', () => {
    const entries: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1010, 'Inspect files in parallel'),
      stepStart(3, 1020, 1, 1),
      assistantMessage(4, 1100, 1, 1, {
        text: 'Running three parallel checks',
        calls: [
          { id: 'c1', name: 'read', args: '{"path":"a.ts"}' },
          { id: 'c2', name: 'subagent', args: '{"task":"audit"}' },
          { id: 'c3', name: 'workflow_run', args: '{"id":"lint"}' },
        ],
      }),
      toolCallEvent(5, 1110, 1, 1, 'c1', 'read', '{"path":"a.ts"}'),
      toolCallEvent(6, 1115, 1, 1, 'c2', 'subagent', '{"task":"audit"}'),
      toolCallEvent(7, 1120, 1, 1, 'c3', 'workflow_run', '{"id":"lint"}'),
      toolResultEvent(8, 1210, 1, 1, 'c1', 'file content'),
      toolResultEvent(9, 1260, 1, 1, 'c3', 'lint error', { isError: true, reason: '1 error' }),
      stepStart(10, 1300, 1, 2),
      assistantMessage(11, 1450, 1, 2, { text: 'Summary ready' }),
    ]

    const graph = foldExecutionGraph(entries, {
      tokenUsage: { uncachedInputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 200, outputTokens: 150 },
    })
    expect(graph.kpi.kvCache.hitPercentText).toBe('60')
    expect(graph.kpi.totalSteps).toBe(2)
    expect(graph.kpi.totalTools).toBe(3)
    expect(graph.kpi.doneTools).toBe(1)
    expect(graph.kpi.runningTools).toBe(1)
    expect(graph.kpi.errorTools).toBe(1)
    expect(graph.kpi.parallelSubagents).toBe(1)
    expect(graph.kpi.totalSubagentCalls).toBe(1)

    const layout = layoutExecutionGraph(graph)
    const a4 = layout.nodesById.get('assistant:4')!
    const t1 = layout.nodesById.get('tool:c1')!
    const t2 = layout.nodesById.get('tool:c2')!
    const t3 = layout.nodesById.get('tool:c3')!
    const nextAssistant = layout.nodesById.get('assistant:11')!

    // Foldable assistant reserves inline footer height so trigger edges start strictly below the button.
    expect(a4.height).toBe(EXECUTION_FOLDABLE_NODE_HEIGHT)
    expect(t1.y).toBeGreaterThan(a4.y + a4.height)
    expect(t1.rank).toBe(t2.rank)
    expect(t2.rank).toBe(t3.rank)
    expect(t1.y).toBe(t2.y)
    expect(t2.y).toBe(t3.y)
    expect(t1.x).toBeLessThan(t2.x)
    expect(t2.x).toBeLessThan(t3.x)
    expect(nextAssistant.rank).toBe(t1.rank + 1)
    expect(nextAssistant.y).toBeGreaterThan(t1.y)

    expect(classifyExecutionTool('subagent')).toBe('subagent')
    expect(classifyExecutionTool('workflow_run')).toBe('workflow')
    expect(classifyExecutionTool('read')).toBe('standard')
  })

  it('wraps into a new column after every 10 ranks without changing node geometry', () => {
    const entries: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1001, 'Long chain'),
    ]
    let seq = 3
    for (let step = 1; step <= 11; step += 1) {
      entries.push(stepStart(seq++, 1000 + step * 100, 1, step))
      entries.push(assistantMessage(seq++, 1000 + step * 100 + 50, 1, step, { text: `Step ${step}` }))
    }

    const graph = foldExecutionGraph(entries)
    const layout = layoutExecutionGraph(graph)
    expect(layout.nodes).toHaveLength(12)

    const rank9 = layout.nodes.find(node => node.rank === EXECUTION_ROWS_PER_COLUMN - 1)!
    const rank10 = layout.nodes.find(node => node.rank === EXECUTION_ROWS_PER_COLUMN)!
    const rank11 = layout.nodes.find(node => node.rank === EXECUTION_ROWS_PER_COLUMN + 1)!

    expect(rank9.column).toBe(0)
    expect(rank9.row).toBe(9)
    expect(rank10.column).toBe(1)
    expect(rank10.row).toBe(0)
    expect(rank11.column).toBe(1)
    expect(rank11.row).toBe(1)
    expect(rank10.x).toBeGreaterThan(rank9.x)
    expect(rank10.y).toBe(layout.nodes[0]!.y)

    const crossColPath = buildExecutionEdgePath(rank9, rank10)
    expect(crossColPath).toContain('M ')
    expect(crossColPath).toContain('C ')
  })

  it('folds >= 3 tools under one assistant into a fold:<assistantId> capsule in-place with zero coordinate shift', () => {
    const entries: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1010, 'Dense tool batch'),
      stepStart(3, 1020, 1, 1),
      assistantMessage(4, 1050, 1, 1, {
        text: 'Batch 1',
        calls: [
          { id: 'd1', name: 'read', args: '{}' },
          { id: 'd2', name: 'grep', args: '{}' },
          { id: 'd3', name: 'glob', args: '{}' },
        ],
      }),
      toolCallEvent(5, 1060, 1, 1, 'd1', 'read', '{}'),
      toolCallEvent(6, 1061, 1, 1, 'd2', 'grep', '{}'),
      toolCallEvent(7, 1062, 1, 1, 'd3', 'glob', '{}'),
      toolResultEvent(8, 1160, 1, 1, 'd1', 'ok'),
      toolResultEvent(9, 1261, 1, 1, 'd2', 'ok'),
      toolResultEvent(10, 1362, 1, 1, 'd3', 'ok'),
      stepStart(11, 1400, 1, 2),
      assistantMessage(12, 1450, 1, 2, {
        text: 'Batch 2 (small)',
        calls: [
          { id: 's1', name: 'read', args: '{}' },
          { id: 's2', name: 'read', args: '{}' },
        ],
      }),
      toolCallEvent(13, 1460, 1, 2, 's1', 'read', '{}'),
      toolCallEvent(14, 1461, 1, 2, 's2', 'read', '{}'),
      toolResultEvent(15, 1500, 1, 2, 's1', 'ok'),
      toolResultEvent(16, 1510, 1, 2, 's2', 'ok'),
      stepStart(17, 1550, 1, 3),
      assistantMessage(18, 1600, 1, 3, { text: 'Final answer' }),
    ]

    const graph = foldExecutionGraph(entries)
    const layout = layoutExecutionGraph(graph)

    expect(listFoldableAssistantIds(graph)).toEqual(['assistant:4'])

    const expanded = foldExecutionCapsuleView(graph, layout, new Set())
    const collapsed = foldExecutionCapsuleView(graph, layout, new Set(['assistant:4', 'assistant:12']))

    expect(collapsed.capsules).toHaveLength(1)
    expect(collapsed.capsules[0]?.id).toBe('fold:assistant:4')
    expect(collapsed.capsules[0]?.toolCount).toBe(3)
    expect(collapsed.hiddenIds.has('tool:d1')).toBe(true)
    expect(collapsed.hiddenIds.has('tool:d2')).toBe(true)
    expect(collapsed.hiddenIds.has('tool:d3')).toBe(true)
    expect(collapsed.hiddenIds.has('tool:s1')).toBe(false)

    // In-place invariant: canvas size and EVERY surviving node's (x, y) remain 100% identical.
    expect(collapsed.width).toBe(expanded.width)
    expect(collapsed.height).toBe(expanded.height)
    for (const node of collapsed.visibleNodes) {
      const before = layout.nodesById.get(node.id)!
      expect(node.x).toBe(before.x)
      expect(node.y).toBe(before.y)
    }

    // Surrogate-safe UTF-16 truncation never splits an emoji pair.
    expect(truncateSafe('A😀B', 2)).toEqual({ text: 'A…', truncated: true })
  })

  it('preserves column on folded capsules so cross-column wrap edges route right-to-left instead of bottom-to-top', () => {
    // Case A: assistant at rank 9 (col 0) -> 3 folded tools at rank 10 (col 1)
    const entriesA: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1001, 'Wrap before tools'),
    ]
    let seq = 3
    for (let step = 1; step <= 8; step += 1) {
      entriesA.push(stepStart(seq++, 1000 + step * 50, 1, step))
      entriesA.push(assistantMessage(seq++, 1000 + step * 50 + 20, 1, step, { text: `Step ${step}` }))
    }
    const rank9Seq = seq++
    entriesA.push(stepStart(seq++, 2000, 1, 9))
    entriesA.push(assistantMessage(rank9Seq, 2010, 1, 9, {
      text: 'Trigger across column wrap',
      calls: [
        { id: 'w1', name: 'read', args: '{}' },
        { id: 'w2', name: 'grep', args: '{}' },
        { id: 'w3', name: 'glob', args: '{}' },
      ],
    }))
    entriesA.push(toolCallEvent(seq++, 2020, 1, 9, 'w1', 'read', '{}'))
    entriesA.push(toolCallEvent(seq++, 2021, 1, 9, 'w2', 'grep', '{}'))
    entriesA.push(toolCallEvent(seq++, 2022, 1, 9, 'w3', 'glob', '{}'))

    const graphA = foldExecutionGraph(entriesA)
    const layoutA = layoutExecutionGraph(graphA)
    const assistantAId = `assistant:${rank9Seq}`
    const assistantAPos = layoutA.nodesById.get(assistantAId)!
    const toolW1Pos = layoutA.nodesById.get('tool:w1')!
    expect(assistantAPos.column).toBe(0)
    expect(toolW1Pos.column).toBe(1)

    const foldedA = foldExecutionCapsuleView(graphA, layoutA, new Set([assistantAId]))
    const capsuleA = foldedA.capsules[0]!
    expect(capsuleA.column).toBe(1)

    const pathA = buildExecutionEdgePath(assistantAPos, capsuleA)
    expect(pathA.startsWith(`M ${assistantAPos.x + assistantAPos.width} ${assistantAPos.y + assistantAPos.height / 2} C `)).toBe(true)
    expect(pathA.endsWith(`, ${capsuleA.x} ${capsuleA.y + capsuleA.height / 2}`)).toBe(true)

    // Case B: 3 folded tools at rank 9 (col 0) -> next assistant at rank 10 (col 1)
    const entriesB: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1001, 'Wrap after tools'),
    ]
    seq = 3
    for (let step = 1; step <= 7; step += 1) {
      entriesB.push(stepStart(seq++, 1000 + step * 50, 1, step))
      entriesB.push(assistantMessage(seq++, 1000 + step * 50 + 20, 1, step, { text: `Step ${step}` }))
    }
    const rank8Seq = seq++
    entriesB.push(stepStart(seq++, 2000, 1, 8))
    entriesB.push(assistantMessage(rank8Seq, 2010, 1, 8, {
      text: 'Tools at bottom of col 0',
      calls: [
        { id: 'b1', name: 'read', args: '{}' },
        { id: 'b2', name: 'grep', args: '{}' },
        { id: 'b3', name: 'glob', args: '{}' },
      ],
    }))
    entriesB.push(toolCallEvent(seq++, 2020, 1, 8, 'b1', 'read', '{}'))
    entriesB.push(toolCallEvent(seq++, 2021, 1, 8, 'b2', 'grep', '{}'))
    entriesB.push(toolCallEvent(seq++, 2022, 1, 8, 'b3', 'glob', '{}'))
    const rank10Seq = seq++
    entriesB.push(stepStart(seq++, 2100, 1, 9))
    entriesB.push(assistantMessage(rank10Seq, 2110, 1, 9, { text: 'Top of col 1' }))

    const graphB = foldExecutionGraph(entriesB)
    const layoutB = layoutExecutionGraph(graphB)
    const assistantBId = `assistant:${rank8Seq}`
    const nextAssistantPos = layoutB.nodesById.get(`assistant:${rank10Seq}`)!
    const foldedB = foldExecutionCapsuleView(graphB, layoutB, new Set([assistantBId]))
    const capsuleB = foldedB.capsules[0]!
    expect(capsuleB.column).toBe(0)
    expect(nextAssistantPos.column).toBe(1)

    const pathB = buildExecutionEdgePath(capsuleB, nextAssistantPos)
    expect(pathB.startsWith(`M ${capsuleB.x + capsuleB.width} ${capsuleB.y + capsuleB.height / 2} C `)).toBe(true)
    expect(pathB.endsWith(`, ${nextAssistantPos.x} ${nextAssistantPos.y + nextAssistantPos.height / 2}`)).toBe(true)
  })

  it('anchors live streaming assistant upstream of tool/call and never emits inverted fan_in:tool -> assistant:live edges', () => {
    const streamingEntries: SessionEventLikeEntry[] = [
      turnStart(1, 1000, 1),
      userMessage(2, 1010, 'Stream then call tool'),
      stepStart(3, 1020, 1, 1),
      assistantLiveChunk(4, 1030, 1, 1, 'Checking repository state...'),
      toolCallEvent(5, 1040, 1, 1, 'live-c1', 'read', '{"path":"README.md"}'),
      assistantLiveChunk(6, 1050, 1, 1, ' reading now.'),
    ]

    const liveGraph = foldExecutionGraph(streamingEntries)
    expect(liveGraph.edges).toContainEqual({
      id: 'sequence:turn:2->assistant:live:1:1',
      kind: 'sequence',
      source: 'turn:2',
      target: 'assistant:live:1:1',
    })
    expect(liveGraph.edges).toContainEqual({
      id: 'triggers:assistant:live:1:1->tool:live-c1',
      kind: 'triggers',
      source: 'assistant:live:1:1',
      target: 'tool:live-c1',
    })
    expect(liveGraph.edges.some(edge => edge.source === 'tool:live-c1' && edge.target === 'assistant:live:1:1')).toBe(false)

    const liveAssistantNodes = liveGraph.nodes.filter(node => node.kind === 'assistant')
    expect(liveAssistantNodes).toHaveLength(1)
    expect(liveAssistantNodes[0]).toMatchObject({
      id: 'assistant:live:1:1',
      status: 'running',
      callIds: ['live-c1'],
    })
    expect(liveAssistantNodes[0]?.textPreview).toContain('Checking repository state... reading now.')

    const liveLayout = layoutExecutionGraph(liveGraph)
    expect(liveLayout.nodesById.get('turn:2')!.rank).toBe(0)
    expect(liveLayout.nodesById.get('assistant:live:1:1')!.rank).toBe(1)
    expect(liveLayout.nodesById.get('tool:live-c1')!.rank).toBe(2)

    // When assistant/message settles the same step later, it replaces the live anchor in-place without inversion.
    const settledEntries: SessionEventLikeEntry[] = [
      ...streamingEntries,
      assistantMessage(7, 1080, 1, 1, {
        text: 'Checking repository state... reading now.',
        calls: [{ id: 'live-c1', name: 'read', args: '{"path":"README.md"}' }],
      }),
      toolResultEvent(8, 1120, 1, 1, 'live-c1', 'ok'),
      stepStart(9, 1140, 1, 2),
      assistantMessage(10, 1180, 1, 2, { text: 'Done' }),
    ]
    const settledGraph = foldExecutionGraph(settledEntries)
    expect(settledGraph.nodes.filter(node => node.kind === 'assistant').map(node => node.id)).toEqual([
      'assistant:7',
      'assistant:10',
    ])
    expect(settledGraph.edges).toContainEqual({
      id: 'sequence:turn:2->assistant:7',
      kind: 'sequence',
      source: 'turn:2',
      target: 'assistant:7',
    })
    expect(settledGraph.edges).toContainEqual({
      id: 'triggers:assistant:7->tool:live-c1',
      kind: 'triggers',
      source: 'assistant:7',
      target: 'tool:live-c1',
    })
    expect(settledGraph.edges).toContainEqual({
      id: 'fan_in:tool:live-c1->assistant:10',
      kind: 'fan_in',
      source: 'tool:live-c1',
      target: 'assistant:10',
    })
    expect(settledGraph.edges.some(edge => edge.source === 'tool:live-c1' && edge.target === 'assistant:7')).toBe(false)
  })
})
