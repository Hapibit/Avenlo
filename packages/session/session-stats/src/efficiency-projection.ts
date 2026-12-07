/**
 * The `sessionEfficiency` projection unit: a pure whole-log fold of harness
 * cost-and-context savings events (`compaction/prune`, `compaction/summary`,
 * `image/offload`, and deferred-tool counts from `request/header`).
 *
 * Kept strictly decoupled from runtime compaction/image plugins so this package
 * adds zero dependencies while still reading every durable log event safely.
 *
 * @module @deepseek-ai/dsh-session-stats/efficiency-projection
 */

import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEfficiencyProjection } from './types.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    sessionEfficiency: SessionEfficiencyProjection
  }
}

const sessionEfficiencySchema = z.object({
  prunedTokens: z.number().int().nonnegative(),
  prunedCount: z.number().int().nonnegative(),
  compactedTokens: z.number().int().nonnegative(),
  compactionCount: z.number().int().nonnegative(),
  offloadedImages: z.number().int().nonnegative(),
  deferredTools: z.number().int().nonnegative(),
  totalTools: z.number().int().nonnegative(),
}).strict()

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const rounded = Math.round(value)
  return Number.isSafeInteger(rounded) ? rounded : null
}

function countOffloadedImages(data: unknown): number {
  if (!isPlainRecord(data) || !Array.isArray(data['targets'])) return 0
  let total = 0
  for (const target of data['targets']) {
    if (!isPlainRecord(target) || !Array.isArray(target['imageIndexes'])) continue
    total += target['imageIndexes'].length
  }
  return total
}

function countHeaderTools(data: unknown): { deferredTools: number; totalTools: number } | null {
  if (!isPlainRecord(data) || !isPlainRecord(data['header'])) return null
  const tools = data['header']['tools']
  if (tools === undefined) return { deferredTools: 0, totalTools: 0 }
  if (!Array.isArray(tools)) return null
  let deferredTools = 0
  for (const tool of tools) {
    if (isPlainRecord(tool) && tool['deferLoading'] === true) {
      deferredTools += 1
    }
  }
  return { deferredTools, totalTools: tools.length }
}

/** The `sessionEfficiency` unit registered on `ctx.sessionProjections`. */
export const sessionEfficiencyProjectionDefinition = {
  key: 'sessionEfficiency',
  stateVersion: 1,
  stateSchema: sessionEfficiencySchema,
  init: (): SessionEfficiencyProjection => ({
    prunedTokens: 0,
    prunedCount: 0,
    compactedTokens: 0,
    compactionCount: 0,
    offloadedImages: 0,
    deferredTools: 0,
    totalTools: 0,
  }),
  apply: (state, event) => {
    const type: string = event.type
    if (type === 'compaction/prune') {
      const data: unknown = event.data
      if (!isPlainRecord(data)) return state
      const tokens = readNonNegativeInt(data['shadowedTokenCount'])
      if (tokens === null) return state
      return {
        ...state,
        prunedTokens: state.prunedTokens + tokens,
        prunedCount: state.prunedCount + 1,
      }
    }
    if (type === 'compaction/summary') {
      const data: unknown = event.data
      if (!isPlainRecord(data)) return state
      const tokens = readNonNegativeInt(data['shadowedTokenCount'])
      if (tokens === null) return state
      return {
        ...state,
        compactedTokens: state.compactedTokens + tokens,
        compactionCount: state.compactionCount + 1,
      }
    }
    if (type === 'image/offload') {
      const count = countOffloadedImages(event.data)
      if (count <= 0) return state
      return {
        ...state,
        offloadedImages: state.offloadedImages + count,
      }
    }
    if (type === 'request/header') {
      const counts = countHeaderTools(event.data)
      if (counts === null) return state
      if (counts.deferredTools === state.deferredTools && counts.totalTools === state.totalTools) {
        return state
      }
      return {
        ...state,
        deferredTools: counts.deferredTools,
        totalTools: counts.totalTools,
      }
    }
    return state
  },
  wire: {
    viewSchema: sessionEfficiencySchema,
    view: state => ({
      prunedTokens: state.prunedTokens,
      prunedCount: state.prunedCount,
      compactedTokens: state.compactedTokens,
      compactionCount: state.compactionCount,
      offloadedImages: state.offloadedImages,
      deferredTools: state.deferredTools,
      totalTools: state.totalTools,
    }),
  },
} satisfies ProjectionDefinition<'sessionEfficiency', SessionEfficiencyProjection>
