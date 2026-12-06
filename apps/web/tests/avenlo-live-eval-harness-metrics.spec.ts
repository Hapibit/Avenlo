import { describe, expect, it } from 'vitest'
import {
  collectHarnessMetrics,
  formatHarnessMetricsSummary,
  type HarnessSessionEventLike,
} from './avenlo-live-eval-harness-metrics.ts'

describe('avenlo-live-eval harness metrics aggregator', () => {
  it('returns zero-safe defaults for empty event streams', () => {
    const metrics = collectHarnessMetrics([])

    expect(metrics).toEqual({
      kvCache: {
        promptTokens: 0,
        cachedTokens: 0,
        cacheHitRate: 0,
      },
      toolHealth: {
        totalCalls: 0,
        totalErrors: 0,
        errorRate: 0,
        unknownToolErrors: 0,
        invalidArgsErrors: 0,
        byTool: {},
        topErrorTools: [],
      },
      efficiency: {
        turns: 0,
        steps: 0,
        avgStepsPerTurn: 0,
      },
    })
    expect(formatHarnessMetricsSummary(metrics)).toBe(
      'kvCache=0.0% (0/0) | tools=0/0 err (0.0%, unknown=0, invalidArgs=0, top=none) | efficiency=0 steps / 0 turns (avg=0.00)',
    )
  })

  it('computes KV-cache hit rate across DSH disjoint usage, retry attempts, and aggregated promptTokens events', () => {
    const events: HarnessSessionEventLike[] = [
      // Committed assistant message using DSH disjoint TokenUsage (prompt = 400 + 600 + 0 = 1000).
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 400, outputTokens: 80, cacheReadTokens: 600, cacheWriteTokens: 0 },
          stream: [],
        },
      },
      // Retried attempt carrying usage only inside its compacted stream (prompt = 200 + 300 + 100 = 600).
      {
        type: 'assistant/attempt',
        data: {
          turn: 1,
          step: 2,
          stream: [
            { time: 10, chunk: { type: 'usage', usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 100 } } },
          ],
        },
      },
      // Fallback aggregated promptTokens/cachedTokens event (prompt = 400, cached = 100).
      {
        type: 'llm/response',
        data: {
          usage: { promptTokens: 400, cachedTokens: 100 },
        },
      },
    ]

    const metrics = collectHarnessMetrics(events)

    expect(metrics.kvCache.promptTokens).toBe(2000)
    expect(metrics.kvCache.cachedTokens).toBe(1000)
    expect(metrics.kvCache.cacheHitRate).toBe(0.5)
  })

  it('classifies per-tool errors, UNKNOWN_TOOL, INVALID_ARGS, and ranks Top-5 error tools', () => {
    const events: HarnessSessionEventLike[] = [
      // Healthy tool with 2 ok calls
      { type: 'tool/call', data: { callId: 'c1', name: 'avenlo_kb_search' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c1' }, isError: false } } },
      { type: 'tool/call', data: { callId: 'c2', name: 'avenlo_kb_search' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'c2' } } } },

      // Tool A: 3 errors (2 INVALID_ARGS + 1 generic) out of 4 calls
      { type: 'tool/call', data: { callId: 'a1', name: 'tool_alpha' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'a1' }, isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } },
      { type: 'tool/call', data: { callId: 'a2', name: 'tool_alpha' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'a2' }, isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } },
      { type: 'tool/call', data: { callId: 'a3', name: 'tool_alpha' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'a3' }, isError: true }, error: { name: 'RuntimeError', code: 'INTERNAL' } } },
      { type: 'tool/call', data: { callId: 'a4', name: 'tool_alpha' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'a4' }, isError: false } } },

      // Tool B: 2 UNKNOWN_TOOL errors out of 2 calls
      { type: 'tool/call', data: { callId: 'b1', name: 'ghost_tool' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'b1' }, isError: true }, error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } } },
      { type: 'tool/call', data: { callId: 'b2', name: 'ghost_tool' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'b2' }, isError: true }, error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } } },

      // Four more failing tools with 1 error each to verify Top-5 truncation & tie-breaking
      { type: 'tool/call', data: { callId: 'd1', name: 'tool_delta' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'd1' }, isError: true }, error: { name: 'Err', code: 'E_FAIL' } } },

      { type: 'tool/call', data: { callId: 'e1', name: 'tool_echo' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'e1' }, isError: true }, error: { name: 'Err', code: 'E_FAIL' } } },

      { type: 'tool/call', data: { callId: 'f1', name: 'tool_foxtrot' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'f1' }, isError: true }, error: { name: 'Err', code: 'E_FAIL' } } },

      { type: 'tool/call', data: { callId: 'g1', name: 'tool_golf' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'g1' }, isError: true }, error: { name: 'Err', code: 'E_FAIL' } } },
      { type: 'tool/call', data: { callId: 'g2', name: 'tool_golf' } },
      { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'g2' }, isError: false } } },
    ]

    const metrics = collectHarnessMetrics(events)

    expect(metrics.toolHealth.totalCalls).toBe(13)
    expect(metrics.toolHealth.totalErrors).toBe(9)
    expect(metrics.toolHealth.errorRate).toBeCloseTo(9 / 13, 6)
    expect(metrics.toolHealth.unknownToolErrors).toBe(2)
    expect(metrics.toolHealth.invalidArgsErrors).toBe(2)

    expect(metrics.toolHealth.byTool['avenlo_kb_search']).toEqual({
      toolName: 'avenlo_kb_search',
      calls: 2,
      errors: 0,
      errorRate: 0,
      unknownToolErrors: 0,
      invalidArgsErrors: 0,
    })
    expect(metrics.toolHealth.byTool['tool_alpha']).toEqual({
      toolName: 'tool_alpha',
      calls: 4,
      errors: 3,
      errorRate: 0.75,
      unknownToolErrors: 0,
      invalidArgsErrors: 2,
    })
    expect(metrics.toolHealth.byTool['ghost_tool']).toEqual({
      toolName: 'ghost_tool',
      calls: 2,
      errors: 2,
      errorRate: 1,
      unknownToolErrors: 2,
      invalidArgsErrors: 0,
    })

    // Top-5 excludes healthy tools and drops tool_golf (1/2 = 0.5 errorRate) behind 1/1 tools.
    expect(metrics.toolHealth.topErrorTools.map(entry => entry.toolName)).toEqual([
      'tool_alpha',
      'ghost_tool',
      'tool_delta',
      'tool_echo',
      'tool_foxtrot',
    ])
  })

  it('tracks turns, steps, and avgStepsPerTurn accurately', () => {
    const events: HarnessSessionEventLike[] = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'step/start', data: { turn: 1, step: 2 } },
      { type: 'step/start', data: { turn: 1, step: 3 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
      { type: 'step/start', data: { turn: 2, step: 2 } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]

    const metrics = collectHarnessMetrics(events)

    expect(metrics.efficiency).toEqual({
      turns: 2,
      steps: 5,
      avgStepsPerTurn: 2.5,
    })
  })
})
