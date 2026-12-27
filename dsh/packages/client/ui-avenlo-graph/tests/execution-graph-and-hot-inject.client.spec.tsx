// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createScope,
  type SessionBinding,
  type SessionEventLikeEntry,
  type SessionEventWindow,
  type SessionFace,
  type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  executionGraphEn,
  executionGraphZh,
  type ExecutionGraphKey,
} from '../src/client/execution-graph-locales.ts'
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
import { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'
import {
  canSubmitHotInject,
  HOT_INJECT_REVOKE_TIMEOUT_MS,
  isAlreadyClaimedQueueError,
  parseInboxProjection,
  reconcileRevokeMap,
  shouldShowHotInjectDock,
  type HotInjectQueueItemId,
} from '../src/client/hot-inject-state.ts'
import { HotInjectDock } from '../src/client/HotInjectDock.tsx'
import {
  assistantLiveChunk,
  assistantMessage,
  createObservable,
  makeSessionProps,
  makeSessionSnapshot,
  makeTranslator,
  makeWindow,
  mockTabInfo,
  setInputValue,
  standardGlobalProps,
  stepStart,
  toolCallEvent,
  toolResultEvent,
  turnStart,
  userMessage,
} from './execution-graph-test-fixtures.client.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function makeFakeSessionFace(
  sessionId: SessionId,
  sessionObs: ReturnType<typeof createObservable<SessionSnapshot>>,
  overrides: Partial<Pick<SessionFace, 'projections' | 'prompt' | 'updateQueue'>> = {},
): SessionFace {
  const unused = (): Promise<never> => Promise.reject(new Error('unused fake Session operation'))
  return {
    sessionId,
    projections: overrides.projections ?? { faceOf: () => createObservable<unknown>(undefined) },
    workingDirectory: () => undefined,
    executionWorkingDirectory: () => undefined,
    getSnapshot: () => sessionObs.getSnapshot(),
    subscribe: listener => sessionObs.subscribe(listener),
    beginSubmission: () => { throw new Error('unused fake Session operation') },
    prompt: overrides.prompt ?? unused,
    readAttachment: unused,
    updateQueue: overrides.updateQueue ?? unused,
    resumeQueue: unused,
    cancel: unused,
    rename: unused,
    loadOlder: unused,
    consumeOlder: () => false,
    loadThrough: unused,
    command: unused,
  }
}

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

describe('HotInject pure state helpers', () => {
  it('parses next-step steering and next-turn pending inbox lanes and gates dock visibility honestly', () => {
    const items = parseInboxProjection({
      'next-step': [{ id: 'm-steer-1', content: [{ type: 'text', text: 'Focus on tests first' }] }],
      'next-turn': [{ id: 'm-queue-1', content: [{ type: 'text', text: 'Then summarize' }] }],
    })
    expect(items).toEqual([
      { id: 'm-steer-1', lane: 'next-step', status: 'steering', text: 'Focus on tests first', hasAttachments: false },
      { id: 'm-queue-1', lane: 'next-turn', status: 'pending', text: 'Then summarize', hasAttachments: false },
    ])

    expect(shouldShowHotInjectDock(false, [])).toBe(false)
    expect(shouldShowHotInjectDock(true, [])).toBe(true)
    expect(shouldShowHotInjectDock(false, items)).toBe(true)

    expect(canSubmitHotInject({ kind: 'idle' }, 'sess-1', 'check logs', true)).toBe(true)
    expect(canSubmitHotInject({ kind: 'idle' }, 'sess-1', '   ', true)).toBe(false)
    expect(canSubmitHotInject({ kind: 'sending' }, 'sess-1', 'check logs', true)).toBe(false)
    expect(canSubmitHotInject({ kind: 'idle' }, 'sess-1', 'check logs', false)).toBe(false)

    const kept = reconcileRevokeMap(
      { 'm-steer-1': { kind: 'awaiting_projection' }, 'm-gone': { kind: 'awaiting_projection' } },
      items,
    )
    expect(Object.keys(kept)).toEqual(['m-steer-1'])

    // Strict queue-claimed error classification: never misclassify generic "not found" errors.
    expect(isAlreadyClaimedQueueError('session/queue-item-not-found', 'Queue item missing')).toBe(true)
    expect(isAlreadyClaimedQueueError(undefined, 'queued item is no longer pending')).toBe(true)
    expect(isAlreadyClaimedQueueError(undefined, 'Message already picked by model')).toBe(true)
    expect(isAlreadyClaimedQueueError(undefined, 'already claimed')).toBe(true)
    expect(isAlreadyClaimedQueueError(undefined, 'already consumed')).toBe(true)
    expect(isAlreadyClaimedQueueError(undefined, 'File not found on disk')).toBe(false)
    expect(isAlreadyClaimedQueueError('fs/not-found', 'File not found on disk')).toBe(false)
    expect(isAlreadyClaimedQueueError(undefined, 'Session not found')).toBe(false)
    expect(isAlreadyClaimedQueueError(undefined, '404 Not Found')).toBe(false)
  })
})

describe('ExecutionGraphTab and HotInjectDock UI components & regressions', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      const current = root
      act(() => { current.unmount() })
      root = undefined
    }
    container.remove()
    document.documentElement.style.colorScheme = ''
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('enforces semantic tokens, >=12px typography, >=44px coarse targets, inset:0 pulse ring, corner-shape, and narrow dock wrapping', () => {
    const execCss = readFileSync(resolve(import.meta.dirname, '../src/client/ExecutionGraphTab.module.css'), 'utf8')
    const dockCss = readFileSync(resolve(import.meta.dirname, '../src/client/HotInjectDock.module.css'), 'utf8')

    for (const cssText of [execCss, dockCss]) {
      expect(cssText).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
      expect(cssText).not.toMatch(/\brgba?\s*\(/u)
      expect(cssText).not.toMatch(/backdrop-filter/u)
      expect(cssText).toContain('prefers-reduced-motion')
      expect(cssText).toContain('forced-colors: active')
      expect(cssText).toContain(':focus-visible')
      expect(cssText).toContain('corner-shape: round')
      expect(cssText).toContain('min-block-size: 44px')
      // Every declared pixel font-size stays >= 12px for CJK legibility.
      for (const match of cssText.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/gu)) {
        expect(Number(match[1])).toBeGreaterThanOrEqual(12)
      }
    }

    expect(execCss).toContain('inset: 0;')
    expect(execCss).not.toContain('bottom: -11px')
    expect(execCss).toContain('--exec-ink-success:')
    expect(execCss).toContain('--exec-ink-error:')
    expect(execCss).toContain('--exec-ink-business:')
    expect(dockCss).toContain('opacity: 0.72')
    expect(dockCss).toContain('order: -1;')
    expect(dockCss).toContain('flex: 1 1 100%;')
    expect(dockCss).toMatch(/\.formRow\s*\{[^}]*flex-wrap:\s*wrap/su)
  })

  it('renders ExecutionGraphTab, auto-centers 360px viewport on mount/switch, keeps fold toggle inside nodeShell, and folds in-place', () => {
    const sid1 = SessionId('exec-sess-1')
    const sid2 = SessionId('exec-sess-2')
    const sub1 = SessionId('exec-sub-1')
    const sub2 = SessionId('exec-sub-2')
    const sessionObs1 = createObservable(makeSessionSnapshot(sid1, { running: true }))
    const subagentSessions: typeof standardGlobalProps.useSessions = select => select({
      ids: [sid1, sub1, sub2],
      byId: {
        [sid1]: { id: sid1, displayTitle: 'Root', running: true, retainedBy: {}, blank: false, updatedAt: 1000 },
        [sub1]: { id: sub1, parentId: sid1, origin: 'subagent', displayTitle: 'Sub 1', running: true, retainedBy: {}, blank: false, updatedAt: 1000 },
        [sub2]: { id: sub2, parentId: sid1, origin: 'subagent', displayTitle: 'Sub 2', running: true, retainedBy: {}, blank: false, updatedAt: 1000 },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    const events1 = createObservable<SessionEventWindow>(makeWindow([]))
    const usage1 = createObservable<unknown>(undefined)

    const events2 = createObservable<SessionEventWindow>(makeWindow([
      turnStart(1, 2000, 1),
      userMessage(2, 2010, 'Second session prompt'),
    ]))
    const usage2 = createObservable<unknown>({
      uncachedInputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0, outputTokens: 60,
    })

    const renderTab = (
      sessionId: SessionId,
      dict: Readonly<Record<ExecutionGraphKey, string>>,
      evObs: ReturnType<typeof createObservable<SessionEventWindow>>,
      tokObs: ReturnType<typeof createObservable<unknown>>,
    ) => {
      act(() => {
        root!.render(
          <ExecutionGraphTab
            {...standardGlobalProps}
            useSessions={subagentSessions}
            {...makeSessionProps(sessionId, sessionObs1)}
            useTabInfo={() => mockTabInfo}
            t={makeTranslator(dict) as never}
            eventSource={evObs}
            tokenUsageSource={tokObs}
          />,
        )
      })
    }

    // 1. Empty state + honest unknown KV-Cache ("—", never "0%").
    renderTab(sid1, executionGraphZh, events1, usage1)
    expect(container.querySelector('[data-execution-empty]')).not.toBeNull()
    expect(container.textContent).toContain('暂无执行记录')
    expect(container.querySelector('[data-kpi-value="kv-cache"]')?.textContent).toBe('—')

    document.documentElement.style.colorScheme = 'dark'
    renderTab(sid1, executionGraphEn, events1, usage1)
    expect(container.textContent).toContain('No execution activity yet')

    // 2. Populate live events with 3 parallel tools + mock 360px sidebar clientWidth.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
    act(() => {
      usage1.set({ uncachedInputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 50, outputTokens: 200 })
      events1.set(makeWindow([
        turnStart(1, 1000, 1),
        userMessage(2, 1010, 'Run diagnostics'),
        stepStart(3, 1020, 1, 1),
        assistantMessage(4, 1100, 1, 1, {
          text: 'Checking workspace',
          calls: [
            { id: 't1', name: 'read', args: '{"file":"a.ts"}' },
            { id: 't2', name: 'subagent', args: '{"role":"verifier"}' },
            { id: 't3', name: 'grep', args: '{"q":"TODO"}' },
          ],
        }),
        toolCallEvent(5, 1110, 1, 1, 't1', 'read', '{"file":"a.ts"}'),
        toolCallEvent(6, 1115, 1, 1, 't2', 'subagent', '{"role":"verifier"}'),
        toolCallEvent(7, 1120, 1, 1, 't3', 'grep', '{"q":"TODO"}'),
        toolResultEvent(8, 1210, 1, 1, 't1', 'export const ok = true'),
        toolResultEvent(9, 1260, 1, 1, 't3', 'match failed', { isError: true, reason: 'timeout' }),
        stepStart(10, 1300, 1, 2),
        assistantMessage(11, 1450, 1, 2, { text: 'Done inspecting' }),
      ], 2))
    })

    renderTab(sid1, executionGraphZh, events1, usage1)
    expect(container.querySelector('[data-kpi-value="kv-cache"]')?.textContent).toBe('80%')
    expect(container.querySelector('[data-kpi-value="steps"]')?.textContent).toBe('2')
    expect(container.querySelector('[data-kpi-value="tools"]')?.textContent).toBe('3')
    expect(container.querySelector('[data-kpi-value="subagents"]')?.textContent).toContain('2')

    // Auto-centered scrollLeft for 360px right sidebar.
    const canvasBefore = container.querySelector('[data-execution-canvas]')!
    const stageWidth = Number(canvasBefore.getAttribute('data-canvas-width'))
    const viewport = container.querySelector('[data-execution-viewport]') as HTMLDivElement
    expect(viewport.scrollLeft).toBe(Math.max(0, Math.round((stageWidth - 360) / 2)))

    // Foldable assistant's inline fold button lives inside its nodeShell (not floating outside over edges).
    const assistant4Wrap = container.querySelector('[data-execution-node-id="assistant:4"]')!
    expect(assistant4Wrap.querySelector('[data-fold-toggle="assistant:4"]')).not.toBeNull()

    const assistant11Before = container.querySelector('[data-execution-node-id="assistant:11"]')!
    const beforeX = assistant11Before.getAttribute('data-execution-x')
    const beforeY = assistant11Before.getAttribute('data-execution-y')
    const beforeW = canvasBefore.getAttribute('data-canvas-width')
    const beforeH = canvasBefore.getAttribute('data-canvas-height')

    // Open & Escape-close detail drawer.
    const toolBtn = container.querySelector('[data-execution-node-id="tool:t1"] button') as HTMLButtonElement
    act(() => { toolBtn.click() })
    const drawer = container.querySelector('[data-execution-detail-drawer]')
    expect(drawer?.textContent).toContain('read')
    expect(drawer?.textContent).toContain('export const ok = true')

    act(() => {
      container.querySelector('[data-avenlo-execution-graph]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
    })
    expect(container.querySelector('[data-execution-detail-drawer]')).toBeNull()

    // In-place fold keeps coordinates, canvas dimensions, and viewport scrollLeft stable.
    const foldAllBtn = container.querySelector('[data-fold-all-btn]') as HTMLButtonElement
    act(() => { foldAllBtn.click() })
    expect(container.querySelector('[data-execution-capsule-id="fold:assistant:4"]')).not.toBeNull()
    expect(container.querySelector('[data-execution-node-id="tool:t1"]')).toBeNull()
    expect(container.querySelector('[data-execution-node-id="assistant:11"]')!.getAttribute('data-execution-x')).toBe(beforeX)
    expect(container.querySelector('[data-execution-node-id="assistant:11"]')!.getAttribute('data-execution-y')).toBe(beforeY)
    expect(container.querySelector('[data-execution-canvas]')!.getAttribute('data-canvas-width')).toBe(beforeW)
    expect(container.querySelector('[data-execution-canvas]')!.getAttribute('data-canvas-height')).toBe(beforeH)

    // Expand back via capsule click, then switch session.
    act(() => { (container.querySelector('[data-execution-capsule-id="fold:assistant:4"] button') as HTMLButtonElement).click() })
    expect(container.querySelector('[data-execution-node-id="tool:t1"]')).not.toBeNull()

    renderTab(sid2, executionGraphZh, events2, usage2)
    expect(container.querySelector('[data-avenlo-execution-graph]')?.getAttribute('data-session-id')).toBe(sid2)
    expect(container.textContent).toContain('Second session prompt')
    expect(container.querySelector('[data-kpi-value="kv-cache"]')?.textContent).toBe('80%')
  })

  it('hides HotInjectDock when idle+empty, steers on Enter/click, and performs honest non-optimistic revoke', async () => {
    const sid = SessionId('hot-sess-1')
    const sessionObs = createObservable(makeSessionSnapshot(sid, { running: false }))
    const inboxObs = createObservable<unknown>({ 'next-step': [], 'next-turn': [] })
    const promptMock = vi.fn<SessionFace['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
    const updateQueueDeferred = Promise.withResolvers<RemoteResult<{ accepted: true }>>()
    const updateQueueMock = vi.fn<SessionFace['updateQueue']>(() => updateQueueDeferred.promise)

    const fakeSession = makeFakeSessionFace(sid, sessionObs, {
      projections: { faceOf: (key: string) => (key === 'inbox' ? inboxObs : createObservable(undefined)) },
      prompt: promptMock,
      updateQueue: updateQueueMock,
    })

    const renderDock = (dict: Readonly<Record<ExecutionGraphKey, string>> = executionGraphZh) => {
      act(() => {
        root!.render(
          <HotInjectDock
            {...standardGlobalProps}
            {...makeSessionProps(sid, sessionObs)}
            t={makeTranslator(dict) as never}
            session={fakeSession}
          />,
        )
      })
    }

    renderDock()
    expect(container.innerHTML).toBe('')

    act(() => { sessionObs.set(makeSessionSnapshot(sid, { running: true })) })
    renderDock()
    const input = container.querySelector('[data-hot-inject-input]') as HTMLInputElement
    const sendBtn = container.querySelector('[data-hot-inject-send]') as HTMLButtonElement
    expect(sendBtn.disabled).toBe(true)

    act(() => { setInputValue(input, 'Skip docs and fix the failing test') })
    await act(async () => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(promptMock).toHaveBeenCalledWith([{ type: 'text', text: 'Skip docs and fix the failing test' }], 'steer')
    expect(container.querySelector('[data-hot-inject-ack]')?.textContent).toContain(executionGraphZh.hotInjectSent)

    // Failed steer preserves user draft and surfaces host error.
    promptMock.mockResolvedValueOnce({
      ok: false,
      error: {
        isDSHRemoteError: true, name: 'RemoteError', code: 'session/agent-busy',
        message: 'Turn already ending', details: { reason: 'ending' },
      },
    })
    act(() => { setInputValue(input, 'Keep my draft') })
    await act(async () => { sendBtn.click(); await Promise.resolve() })
    expect(input.value).toBe('Keep my draft')
    expect(container.querySelector('[data-hot-inject-ack]')?.textContent).toContain('Turn already ending')

    // Host inbox items + honest non-optimistic revoke.
    // F1-G: HotInjectDock renders strictly `next-step` steering items; `next-turn` is owned by native QueueDock.
    const steerId = 'msg-steer-1' as HotInjectQueueItemId
    const steerId2 = 'msg-steer-2' as HotInjectQueueItemId
    const queueId = 'msg-queue-2' as HotInjectQueueItemId
    act(() => {
      inboxObs.set({
        'next-step': [
          { id: steerId, content: [{ type: 'text', text: 'Steer msg' }] },
          { id: steerId2, content: [{ type: 'text', text: 'Second steer msg' }] },
        ],
        'next-turn': [{ id: queueId, content: [{ type: 'text', text: 'Queued msg' }] }],
      })
    })
    expect(container.querySelector(`[data-hot-inject-item="${steerId}"]`)?.getAttribute('data-inbox-status')).toBe('steering')
    expect(container.querySelector(`[data-hot-inject-item="${steerId2}"]`)?.getAttribute('data-inbox-status')).toBe('steering')
    expect(container.querySelector(`[data-hot-inject-item="${queueId}"]`)).toBeNull()

    const revokeSteerBtn = container.querySelector(`[data-hot-inject-revoke="${steerId}"]`) as HTMLButtonElement
    act(() => { revokeSteerBtn.click() })
    expect(updateQueueMock).toHaveBeenCalledWith(steerId, { kind: 'remove' })
    expect(revokeSteerBtn.disabled).toBe(true)
    expect(revokeSteerBtn.textContent).toBe('撤回中…')
    expect(container.querySelector(`[data-hot-inject-item="${steerId}"]`)).not.toBeNull()

    await act(async () => {
      updateQueueDeferred.resolve({ ok: true, value: { accepted: true } })
      await Promise.resolve()
    })
    expect(container.querySelector(`[data-hot-inject-item="${steerId}"]`)).not.toBeNull()

    act(() => {
      inboxObs.set({
        'next-step': [{ id: steerId2, content: [{ type: 'text', text: 'Second steer msg' }] }],
        'next-turn': [{ id: queueId, content: [{ type: 'text', text: 'Queued msg' }] }],
      })
    })
    expect(container.querySelector(`[data-hot-inject-item="${steerId}"]`)).toBeNull()
    expect(container.querySelector(`[data-hot-inject-item="${queueId}"]`)).toBeNull()

    updateQueueMock.mockResolvedValueOnce({
      ok: false,
      error: {
        isDSHRemoteError: true, name: 'RemoteError', code: 'session/queue-item-not-found',
        message: 'Queue item not found', details: { itemId: steerId2 },
      },
    })
    await act(async () => {
      (container.querySelector(`[data-hot-inject-revoke="${steerId2}"]`) as HTMLButtonElement).click()
      await Promise.resolve()
    })
    expect(container.querySelector(`[data-hot-inject-revoke-error="${steerId2}"]`)?.textContent).toBe('该指令已被执行，无法撤回')

    act(() => { sessionObs.set(makeSessionSnapshot(sid, { running: false })) })
    renderDock()
    expect(container.querySelector('[data-avenlo-hot-inject-dock]')).not.toBeNull()
    // Clearing `next-step` hides HotInjectDock when idle even if `next-turn` still has items for QueueDock.
    act(() => {
      inboxObs.set({
        'next-step': [],
        'next-turn': [{ id: queueId, content: [{ type: 'text', text: 'Queued msg' }] }],
      })
    })
    expect(container.querySelector('[data-avenlo-hot-inject-dock]')).toBeNull()
  })

  it('prevents same-frame double steer/revoke, blocks IME keyCode 229 Enter, guards A->B->A ABA + unmount, and recovers revoke timeout', async () => {
    vi.useFakeTimers()
    const sidA = SessionId('hot-aba-a')
    const sidB = SessionId('hot-aba-b')
    const itemId = 'msg-race-1' as HotInjectQueueItemId
    const sessionObsA = createObservable(makeSessionSnapshot(sidA, { running: true }))
    const sessionObsB = createObservable(makeSessionSnapshot(sidB, { running: true }))
    const inboxObsA = createObservable<unknown>({
      'next-step': [{ id: itemId, content: [{ type: 'text', text: 'Race item' }] }],
      'next-turn': [],
    })
    const inboxObsB = createObservable<unknown>({ 'next-step': [], 'next-turn': [] })

    const steerDeferred1 = Promise.withResolvers<RemoteResult<{ accepted: true }>>()
    const steerMock = vi.fn<NonNullable<Parameters<typeof HotInjectDock>[0]['sendSteer']>>()
      .mockImplementationOnce(() => steerDeferred1.promise)
    const revokeDeferred1 = Promise.withResolvers<RemoteResult<{ accepted: true }>>()
    const revokeMock = vi.fn<NonNullable<Parameters<typeof HotInjectDock>[0]['revokeItem']>>()
      .mockImplementationOnce(() => revokeDeferred1.promise)
      .mockResolvedValue({
        ok: false,
        error: {
          isDSHRemoteError: true, name: 'RemoteError', code: 'session/queue-item-not-found',
          message: 'already claimed', details: { itemId },
        },
      })

    const renderFor = (sid: SessionId) => {
      act(() => {
        root!.render(
          <HotInjectDock
            {...standardGlobalProps}
            {...makeSessionProps(sid, sid === sidA ? sessionObsA : sessionObsB)}
            t={makeTranslator(executionGraphZh) as never}
            inboxSource={sid === sidA ? inboxObsA : inboxObsB}
            sendSteer={steerMock}
            revokeItem={revokeMock}
          />,
        )
      })
    }

    renderFor(sidA)

    // 1. IME keyCode === 229 Enter must be prevented and never fire prompt.
    const input = container.querySelector('[data-hot-inject-input]') as HTMLInputElement
    act(() => { setInputValue(input, '中文组合中') })
    const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(imeEvent, 'keyCode', { value: 229 })
    act(() => { input.dispatchEvent(imeEvent) })
    expect(imeEvent.defaultPrevented).toBe(true)
    expect(steerMock).not.toHaveBeenCalled()

    // 2. Same-frame rapid double submit fires prompt(..., 'steer') ONLY once.
    const form = input.form!
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(steerMock).toHaveBeenCalledTimes(1)

    // 3. Same-frame rapid double click on Revoke fires updateQueue ONLY once (no bogus already-claimed overwrite).
    const revokeBtn = container.querySelector(`[data-hot-inject-revoke="${itemId}"]`) as HTMLButtonElement
    act(() => {
      revokeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      revokeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(revokeMock).toHaveBeenCalledTimes(1)

    // Resolve revoke ok:true without dropping inbox projection -> stays locked, then recovers on conservative timeout.
    await act(async () => {
      revokeDeferred1.resolve({ ok: true, value: { accepted: true } })
      await Promise.resolve()
    })
    expect(container.querySelector(`[data-hot-inject-revoke-error="${itemId}"]`)).toBeNull()
    expect((container.querySelector(`[data-hot-inject-revoke="${itemId}"]`) as HTMLButtonElement).disabled).toBe(true)

    // Still locked right before timeout; never optimistically deleted.
    await act(async () => { await vi.advanceTimersByTimeAsync(HOT_INJECT_REVOKE_TIMEOUT_MS - 1) })
    expect((container.querySelector(`[data-hot-inject-revoke="${itemId}"]`) as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelector(`[data-hot-inject-item="${itemId}"]`)).not.toBeNull()

    // At 12_000ms timeout, row stays intact, button unlocks for retry, and clear timeout notice appears.
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(container.querySelector(`[data-hot-inject-item="${itemId}"]`)).not.toBeNull()
    expect((container.querySelector(`[data-hot-inject-revoke="${itemId}"]`) as HTMLButtonElement).disabled).toBe(false)
    expect(container.querySelector(`[data-hot-inject-revoke-error="${itemId}"]`)?.textContent).toBe(
      executionGraphZh.hotInjectRevokeTimeout,
    )

    // 4. ABA session switch (A -> B -> A): stale epoch-1 steer promise settling after return to A is ignored!
    renderFor(sidB)
    renderFor(sidA)
    const freshInput = container.querySelector('[data-hot-inject-input]') as HTMLInputElement
    act(() => { setInputValue(freshInput, 'Fresh draft in returned A') })
    await act(async () => {
      steerDeferred1.resolve({
        ok: false,
        error: {
          isDSHRemoteError: true, name: 'RemoteError', code: 'session/agent-busy',
          message: 'Stale epoch failure', details: { reason: 'stale' },
        },
      })
      await Promise.resolve()
    })
    expect(freshInput.value).toBe('Fresh draft in returned A')
    expect(container.querySelector('[data-hot-inject-ack]')).toBeNull()

    // 5. Unmount cancels pending timers cleanly with zero React warnings or stray callbacks.
    const steerOk = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const revokeOk = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    act(() => {
      root!.render(
        <HotInjectDock
          {...standardGlobalProps}
          {...makeSessionProps(sidA, sessionObsA)}
          t={makeTranslator(executionGraphZh) as never}
          inboxSource={inboxObsA}
          sendSteer={steerOk}
          revokeItem={revokeOk}
        />,
      )
    })
    act(() => { setInputValue(container.querySelector('[data-hot-inject-input]') as HTMLInputElement, 'Will unmount') })
    await act(async () => {
      (container.querySelector('[data-hot-inject-send]') as HTMLButtonElement).click()
      ;(container.querySelector(`[data-hot-inject-revoke="${itemId}"]`) as HTMLButtonElement).click()
      await Promise.resolve()
    })
    act(() => { root!.unmount(); root = undefined })
    await act(async () => { await vi.advanceTimersByTimeAsync(HOT_INJECT_REVOKE_TIMEOUT_MS + 5000) })
    expect(steerOk).toHaveBeenCalledTimes(1)
    expect(revokeOk).toHaveBeenCalledTimes(1)
  })

  it('resolves binding cleanly through resolveBinding when wired to a live SessionBinding', async () => {
    const sid = SessionId('bound-sess-1')
    const sessionObs = createObservable(makeSessionSnapshot(sid, { running: true }))
    const eventSource = createObservable<SessionEventWindow>(makeWindow([
      turnStart(1, 100, 1),
      userMessage(2, 110, 'Hello live binding'),
    ]))
    const tokenUsageObs = createObservable<unknown>({
      uncachedInputTokens: 25, cacheReadTokens: 75, cacheWriteTokens: 0, outputTokens: 10,
    })
    const cordis = new Context()
    const scope = createScope(cordis, sid)
    try {
      const binding: SessionBinding = {
        sessionId: sid,
        eventSource,
        session: makeFakeSessionFace(sid, sessionObs, {
          projections: { faceOf: (key: string) => (key === 'tokenUsage' ? tokenUsageObs : createObservable(undefined)) },
        }),
        ctx: scope.ctx,
      }

      act(() => {
        root!.render(
          <ExecutionGraphTab
            {...standardGlobalProps}
            {...makeSessionProps(sid, sessionObs)}
            useTabInfo={() => mockTabInfo}
            t={makeTranslator(executionGraphEn) as never}
            resolveBinding={id => (id === sid ? binding : undefined)}
          />,
        )
      })

      expect(container.textContent).toContain('Hello live binding')
      expect(container.querySelector('[data-kpi-value="kv-cache"]')?.textContent).toBe('75%')
    } finally {
      await scope.fiber.dispose()
      await cordis.fiber.dispose()
    }
  })
})
