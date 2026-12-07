// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionEfficiencyProjection } from '@deepseek-ai/dsh-session-stats/client'
import { UsagePill, type StatPillProps } from '../src/client/chat/StatsPills.tsx'
import { TurnUsagePanel } from '../src/client/chat/TurnUsagePanel.tsx'
import {
  computeSessionEfficiencySummary,
  estimatedCacheInputSavingsPercent,
  resolveCacheHitTier,
} from '../src/client/chat/efficiency-metrics.ts'
import { en, zh } from '../src/client/locale.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'

const tEn: StatPillProps['t'] = makeTranslate(en, commonEn)
const tZh: StatPillProps['t'] = makeTranslate(zh, commonZh)

afterEach(cleanup)

function makeUsageProps(
  projections: {
    readonly tokenUsage?: {
      uncachedInputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      outputTokens: number
    }
    readonly sessionEfficiency?: SessionEfficiencyProjection
  },
  options: { readonly mode?: 'compact' | 'detailed'; readonly t?: StatPillProps['t'] } = {},
): StatPillProps {
  const snapshot = chatSnapshotFixture({})
  const source = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  }
  const values: Record<string, unknown> = {
    ...(projections.tokenUsage === undefined ? {} : { tokenUsage: projections.tokenUsage }),
    ...(projections.sessionEfficiency === undefined ? {} : { sessionEfficiency: projections.sessionEfficiency }),
  }
  const useProjection: StatPillProps['useProjection'] = (key: string) => values[key]
  const mode = options.mode ?? 'detailed'
  return {
    useChat: bindSnapshotSelector(source),
    useProjection,
    usePerformanceUsage: selector => selector(mode),
    t: options.t ?? tEn,
  }
}

describe('efficiency-metrics pure calculations', () => {
  it('computes honest prompt-cache input savings estimate capped at 90%', () => {
    expect(estimatedCacheInputSavingsPercent(0, 1000)).toBeNull()
    expect(estimatedCacheInputSavingsPercent(900, 0)).toBeNull()
    expect(estimatedCacheInputSavingsPercent(NaN, 1000)).toBeNull()
    expect(estimatedCacheInputSavingsPercent(900, Infinity)).toBeNull()
    expect(estimatedCacheInputSavingsPercent(900, 1000)).toBe(81)
    expect(estimatedCacheInputSavingsPercent(1000, 1000)).toBe(90)
    expect(estimatedCacheInputSavingsPercent(500, 1000)).toBe(45)
  })

  it('classifies cache-hit visual tiers cleanly', () => {
    expect(resolveCacheHitTier(NaN, 1000)).toBe('cold')
    expect(resolveCacheHitTier(0, 1000)).toBe('cold')
    expect(resolveCacheHitTier(450, 1000)).toBe('warming')
    expect(resolveCacheHitTier(700, 1000)).toBe('high')
    expect(resolveCacheHitTier(980, 1000)).toBe('high')
  })

  it('omits efficiency section when all efficiency readings are zero', () => {
    const empty = computeSessionEfficiencySummary(
      {
        prunedTokens: 0,
        prunedCount: 0,
        compactedTokens: 0,
        compactionCount: 0,
        offloadedImages: 0,
        deferredTools: 0,
        totalTools: 6,
      },
      0,
      1000,
    )
    expect(empty.hasEfficiencyRows).toBe(false)
    expect(empty.cacheTier).toBe('cold')
  })
})

describe('UsagePill & TurnUsagePanel KV-Cache and efficiency disclosure', () => {
  it('renders native semantic <progress> bar and full efficiency breakdown when savings exist', () => {
    const props = makeUsageProps({
      tokenUsage: {
        uncachedInputTokens: 1_500,
        cacheReadTokens: 8_500,
        cacheWriteTokens: 0,
        outputTokens: 600,
      },
      sessionEfficiency: {
        prunedTokens: 6_400,
        prunedCount: 2,
        compactedTokens: 12_000,
        compactionCount: 1,
        offloadedImages: 4,
        deferredTools: 18,
        totalTools: 24,
      },
    })
    const view = render(<UsagePill {...props} />)
    fireEvent.click(view.getByRole('button'))

    const dialog = view.getByRole('dialog')
    const bar = dialog.querySelector('progress')
    expect(bar).not.toBeNull()
    expect(bar?.getAttribute('value')).toBe('8500')
    expect(bar?.getAttribute('max')).toBe('10000')
    expect(bar?.getAttribute('data-cache-tier')).toBe('high')
    expect(bar?.getAttribute('aria-label')).toBe('Cache hit rate 85%')

    const eff = dialog.querySelector('[data-session-stats-efficiency]')
    expect(eff).not.toBeNull()
    expect(eff?.textContent).toContain('Efficiency & savings')
    expect(eff?.textContent).toContain('Est. input saved~77%')
    expect(eff?.textContent).toContain('Context trimmed18.4K tok · 3')
    expect(eff?.textContent).toContain('Images offloaded4')
    expect(eff?.textContent).toContain('Deferred tools18 / 24')
  })

  it('localizes every efficiency row in Chinese and omits zero rows', () => {
    const props = makeUsageProps(
      {
        tokenUsage: {
          uncachedInputTokens: 2_000,
          cacheReadTokens: 8_000,
          cacheWriteTokens: 0,
          outputTokens: 500,
        },
        sessionEfficiency: {
          prunedTokens: 0,
          prunedCount: 0,
          compactedTokens: 0,
          compactionCount: 0,
          offloadedImages: 0,
          deferredTools: 12,
          totalTools: 16,
        },
      },
      { t: tZh },
    )
    const view = render(<UsagePill {...props} />)
    fireEvent.click(view.getByRole('button'))

    const eff = view.getByRole('dialog').querySelector('[data-session-stats-efficiency]')
    expect(eff).not.toBeNull()
    expect(eff?.textContent).toContain('效率与节省')
    expect(eff?.textContent).toContain('估算省输入费约 72%')
    expect(eff?.textContent).toContain('工具延迟加载12 / 16')
    expect(eff?.textContent).not.toContain('上下文瘦身')
    expect(eff?.textContent).not.toContain('旧图主动卸载')
  })

  it('hides efficiency section completely when cache read and optimization counts are zero', () => {
    const props = makeUsageProps({
      tokenUsage: {
        uncachedInputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
      },
    })
    const view = render(<UsagePill {...props} />)
    fireEvent.click(view.getByRole('button'))

    const dialog = view.getByRole('dialog')
    const bar = dialog.querySelector('progress')
    expect(bar?.getAttribute('data-cache-tier')).toBe('cold')
    expect(dialog.querySelector('[data-session-stats-efficiency]')).toBeNull()
  })

  it('renders semantic <progress> bar inside TurnUsagePanel when cache hit is present', () => {
    const view = render(
      <TurnUsagePanel
        usage={{
          uncachedInputTokens: 500,
          cacheReadTokens: 4_500,
          outputTokens: 400,
          totalTokens: 5_400,
        }}
        t={tZh}
      />,
    )
    fireEvent.click(view.getByRole('button'))
    const dialog = view.getByRole('dialog')
    const bar = dialog.querySelector('progress')
    expect(bar).not.toBeNull()
    expect(bar?.getAttribute('value')).toBe('4500')
    expect(bar?.getAttribute('max')).toBe('5000')
    expect(bar?.getAttribute('data-cache-tier')).toBe('high')
    expect(bar?.getAttribute('aria-label')).toBe('缓存命中率 90%')
  })
})
