/**
 * Pure Harness observability metrics aggregator for `avenlo-live-eval.e2e.ts`.
 *
 * Extracts KV-cache hit rate, per-tool health, and turn/step execution efficiency
 * directly from DSH session event snapshots without any I/O or live model calls.
 */

export interface TokenUsageLike {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly promptTokens?: number
  readonly cachedTokens?: number
}

export interface AssistantStreamUsageChunkLike {
  readonly type: string
  readonly usage?: TokenUsageLike
}

export interface HarnessSessionEventLike {
  readonly type: string
  readonly data?: unknown
}

export interface KvCacheMetrics {
  readonly promptTokens: number
  readonly cachedTokens: number
  readonly cacheHitRate: number
}

export interface ToolHealthEntry {
  readonly toolName: string
  readonly calls: number
  readonly errors: number
  readonly errorRate: number
  readonly unknownToolErrors: number
  readonly invalidArgsErrors: number
}

export interface ToolHealthMetrics {
  readonly totalCalls: number
  readonly totalErrors: number
  readonly errorRate: number
  readonly unknownToolErrors: number
  readonly invalidArgsErrors: number
  readonly byTool: Readonly<Record<string, ToolHealthEntry>>
  readonly topErrorTools: readonly ToolHealthEntry[]
}

export interface ExecutionEfficiencyMetrics {
  readonly turns: number
  readonly steps: number
  readonly avgStepsPerTurn: number
}

export interface HarnessMetrics {
  readonly kvCache: KvCacheMetrics
  readonly toolHealth: ToolHealthMetrics
  readonly efficiency: ExecutionEfficiencyMetrics
}

const UNKNOWN_TOOL_NAME = '<unknown>'
const TOP_ERROR_TOOLS_LIMIT = 5

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function extractStreamUsage(stream: unknown): TokenUsageLike | undefined {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record: unknown = stream[index]
    if (!isRecord(record)) continue
    if (record['type'] === 'usage' && isRecord(record['usage'])) {
      return record['usage']
    }
    const chunk = record['chunk']
    if (isRecord(chunk) && chunk['type'] === 'usage' && isRecord(chunk['usage'])) {
      return chunk['usage']
    }
  }
  return undefined
}

function extractUsageFromEvent(event: HarnessSessionEventLike): TokenUsageLike | undefined {
  if (!isRecord(event.data)) return undefined
  if (event.type === 'assistant/message') {
    if (isRecord(event.data['usage'])) return event.data['usage']
    return extractStreamUsage(event.data['stream'])
  }
  if (event.type === 'assistant/attempt') {
    return extractStreamUsage(event.data['stream'])
  }
  if (event.type === 'llm/response' || event.type === 'llm/usage') {
    if (isRecord(event.data['usage'])) return event.data['usage']
    return event.data
  }
  return undefined
}

function accumulateUsage(usage: TokenUsageLike): { readonly promptTokens: number; readonly cachedTokens: number } {
  const inputTokens = nonNegativeFinite(usage.inputTokens)
  if (inputTokens !== undefined) {
    // DSH TokenUsage uses disjoint accounting: inputTokens is uncached input only,
    // while cacheReadTokens and cacheWriteTokens are reported separately.
    const cacheReadTokens = nonNegativeFinite(usage.cacheReadTokens) ?? nonNegativeFinite(usage.cachedTokens) ?? 0
    const cacheWriteTokens = nonNegativeFinite(usage.cacheWriteTokens) ?? 0
    return {
      promptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
      cachedTokens: cacheReadTokens,
    }
  }

  const promptTokens = nonNegativeFinite(usage.promptTokens)
  if (promptTokens !== undefined) {
    const rawCached = nonNegativeFinite(usage.cachedTokens) ?? nonNegativeFinite(usage.cacheReadTokens) ?? 0
    return {
      promptTokens,
      cachedTokens: Math.min(promptTokens, rawCached),
    }
  }

  return { promptTokens: 0, cachedTokens: 0 }
}

interface MutableToolHealth {
  calls: number
  errors: number
  unknownToolErrors: number
  invalidArgsErrors: number
}

/**
 * Aggregate KV-cache, per-tool health, and execution efficiency metrics from session events.
 *
 * @param events - Ordered slice of DSH session events captured during an evaluation run.
 * @returns Structured Harness metrics with zero-safe ratios and Top-5 error tools.
 */
export function collectHarnessMetrics(events: readonly HarnessSessionEventLike[]): HarnessMetrics {
  let promptTokens = 0
  let cachedTokens = 0
  let turns = 0
  let steps = 0

  const callIdToToolName = new Map<string, string>()
  const toolStats = new Map<string, MutableToolHealth>()

  const getOrCreateTool = (toolName: string): MutableToolHealth => {
    const existing = toolStats.get(toolName)
    if (existing !== undefined) return existing
    const created: MutableToolHealth = {
      calls: 0,
      errors: 0,
      unknownToolErrors: 0,
      invalidArgsErrors: 0,
    }
    toolStats.set(toolName, created)
    return created
  }

  for (const event of events) {
    if (event.type === 'turn/start') {
      turns += 1
      continue
    }
    if (event.type === 'step/start') {
      steps += 1
      continue
    }

    const usage = extractUsageFromEvent(event)
    if (usage !== undefined) {
      const delta = accumulateUsage(usage)
      promptTokens += delta.promptTokens
      cachedTokens += delta.cachedTokens
      continue
    }

    if (event.type === 'tool/call' && isRecord(event.data)) {
      const callId = event.data['callId']
      const name = event.data['name']
      if (typeof callId === 'string' && typeof name === 'string' && name.length > 0) {
        callIdToToolName.set(callId, name)
      }
      continue
    }

    if (event.type === 'tool/result' && isRecord(event.data)) {
      const message = isRecord(event.data['message']) ? event.data['message'] : undefined
      const source = message !== undefined && isRecord(message['source']) ? message['source'] : undefined
      const callId = source !== undefined && typeof source['callId'] === 'string' ? source['callId'] : undefined
      const explicitName = typeof event.data['toolName'] === 'string'
        ? event.data['toolName']
        : typeof event.data['name'] === 'string'
          ? event.data['name']
          : undefined
      const toolName = (callId !== undefined ? callIdToToolName.get(callId) : undefined)
        ?? (explicitName !== undefined && explicitName.length > 0 ? explicitName : undefined)
        ?? UNKNOWN_TOOL_NAME

      const stat = getOrCreateTool(toolName)
      stat.calls += 1

      if (message?.['isError'] === true) {
        stat.errors += 1
        const error = isRecord(event.data['error']) ? event.data['error'] : undefined
        const errorCode = typeof error?.['code'] === 'string' ? error['code'] : undefined
        if (errorCode === 'UNKNOWN_TOOL') {
          stat.unknownToolErrors += 1
        } else if (errorCode === 'INVALID_ARGS') {
          stat.invalidArgsErrors += 1
        }
      }
    }
  }

  let totalCalls = 0
  let totalErrors = 0
  let unknownToolErrors = 0
  let invalidArgsErrors = 0

  const entries: ToolHealthEntry[] = [...toolStats.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([toolName, stat]) => {
      totalCalls += stat.calls
      totalErrors += stat.errors
      unknownToolErrors += stat.unknownToolErrors
      invalidArgsErrors += stat.invalidArgsErrors
      return {
        toolName,
        calls: stat.calls,
        errors: stat.errors,
        errorRate: stat.calls > 0 ? stat.errors / stat.calls : 0,
        unknownToolErrors: stat.unknownToolErrors,
        invalidArgsErrors: stat.invalidArgsErrors,
      }
    })

  const byTool: Record<string, ToolHealthEntry> = {}
  for (const entry of entries) {
    byTool[entry.toolName] = entry
  }

  const topErrorTools = entries
    .filter(entry => entry.errors > 0)
    .sort((a, b) =>
      b.errors - a.errors
      || b.errorRate - a.errorRate
      || a.toolName.localeCompare(b.toolName))
    .slice(0, TOP_ERROR_TOOLS_LIMIT)

  return {
    kvCache: {
      promptTokens,
      cachedTokens,
      cacheHitRate: promptTokens > 0 ? cachedTokens / promptTokens : 0,
    },
    toolHealth: {
      totalCalls,
      totalErrors,
      errorRate: totalCalls > 0 ? totalErrors / totalCalls : 0,
      unknownToolErrors,
      invalidArgsErrors,
      byTool,
      topErrorTools,
    },
    efficiency: {
      turns,
      steps,
      avgStepsPerTurn: turns > 0 ? steps / turns : 0,
    },
  }
}

/**
 * Format a compact single-line summary of Harness metrics for logs and diagnostics.
 *
 * @param metrics - Aggregated Harness metrics.
 * @returns Human-readable one-line summary.
 */
export function formatHarnessMetricsSummary(metrics: HarnessMetrics): string {
  const cachePct = (metrics.kvCache.cacheHitRate * 100).toFixed(1)
  const errPct = (metrics.toolHealth.errorRate * 100).toFixed(1)
  const topTools = metrics.toolHealth.topErrorTools.length > 0
    ? metrics.toolHealth.topErrorTools.map(item => `${item.toolName}:${item.errors}/${item.calls}`).join(', ')
    : 'none'
  return [
    `kvCache=${cachePct}% (${metrics.kvCache.cachedTokens}/${metrics.kvCache.promptTokens})`,
    `tools=${metrics.toolHealth.totalErrors}/${metrics.toolHealth.totalCalls} err (${errPct}%, unknown=${metrics.toolHealth.unknownToolErrors}, invalidArgs=${metrics.toolHealth.invalidArgsErrors}, top=${topTools})`,
    `efficiency=${metrics.efficiency.steps} steps / ${metrics.efficiency.turns} turns (avg=${metrics.efficiency.avgStepsPerTurn.toFixed(2)})`,
  ].join(' | ')
}
