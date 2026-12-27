// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  TokenUsageDayDetail,
  TokenUsageHeatmapCell,
  TokenUsageOverview,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { zh, type TokenUsageKey } from '../src/client/usage/token-usage-locales.ts'
import { TokenUsagePage, type TokenUsagePageProps } from '../src/client/usage/TokenUsagePage.tsx'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

function t(key: TokenUsageKey, params?: Record<string, string | number>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function makeSampleOverview(overrides: Partial<TokenUsageOverview> = {}): TokenUsageOverview {
  const cells: TokenUsageHeatmapCell[] = [
    {
      day: '2026-12-20',
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      callCount: 0,
      estimatedTokens: 0,
      level: 0,
    },
    {
      day: '2026-12-21',
      totalTokens: 12_000,
      inputTokens: 4_000,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
      reasoningTokens: 0,
      callCount: 3,
      estimatedTokens: 0,
      level: 1,
    },
    {
      day: '2026-12-22',
      totalTokens: 45_000,
      inputTokens: 10_000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 0,
      outputTokens: 5_000,
      reasoningTokens: 1_200,
      callCount: 8,
      estimatedTokens: 0,
      level: 3,
    },
    {
      day: '2026-12-23',
      totalTokens: 128_000,
      inputTokens: 20_000,
      cacheReadTokens: 96_000,
      cacheWriteTokens: 2_000,
      outputTokens: 10_000,
      reasoningTokens: 2_400,
      callCount: 14,
      estimatedTokens: 3_000,
      level: 4,
    },
  ]
  return {
    range: { days: 365, startDay: '2026-12-20', endDay: '2026-12-23', today: '2026-12-23' },
    sourceFilter: 'all',
    totals: {
      totalTokens: 185_000,
      inputTokens: 34_000,
      cacheReadTokens: 132_000,
      cacheWriteTokens: 2_000,
      outputTokens: 17_000,
      reasoningTokens: 3_600,
      callCount: 25,
      exactTokens: 182_000,
      estimatedTokens: 3_000,
      cacheHitRate: 132_000 / 168_000,
      cacheDenominator: 168_000,
      cost: {
        usd: 0.042,
        cny: 0.3024,
        cacheSavedUsd: 0.0264,
        cacheSavedCny: 0.19,
        pricedCoverage: 1,
      },
    },
    streaks: {
      currentStreakDays: 3,
      longestStreakDays: 3,
      activeDays: 3,
      peakDay: { day: '2026-12-23', totalTokens: 128_000 },
    },
    heatmap: cells,
    byModel: [
      {
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        totalTokens: 150_000,
        inputTokens: 24_000,
        cacheReadTokens: 112_000,
        cacheWriteTokens: 2_000,
        outputTokens: 12_000,
        reasoningTokens: 3_600,
        callCount: 18,
        exactTokens: 150_000,
        estimatedTokens: 0,
        cacheHitRate: 112_000 / 138_000,
        estimatedUsd: 0.032,
        estimatedCny: 0.23,
      },
      {
        provider: 'aliyun-bailian',
        model: 'qwen3.8-omni-flash',
        totalTokens: 35_000,
        inputTokens: 10_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 0,
        callCount: 7,
        exactTokens: 32_000,
        estimatedTokens: 3_000,
        cacheHitRate: 20_000 / 30_000,
        estimatedUsd: 0.01,
        estimatedCny: 0.072,
      },
    ],
    bySource: [
      {
        source: 'chat',
        totalTokens: 150_000,
        inputTokens: 24_000,
        cacheReadTokens: 112_000,
        cacheWriteTokens: 2_000,
        outputTokens: 12_000,
        reasoningTokens: 3_600,
        callCount: 18,
        exactTokens: 150_000,
        estimatedTokens: 0,
        cacheHitRate: 112_000 / 138_000,
        estimatedUsd: 0.032,
        estimatedCny: 0.23,
      },
      {
        source: 'qq',
        totalTokens: 32_000,
        inputTokens: 8_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 4_000,
        reasoningTokens: 0,
        callCount: 6,
        exactTokens: 32_000,
        estimatedTokens: 0,
        cacheHitRate: 20_000 / 28_000,
        estimatedUsd: 0.01,
        estimatedCny: 0.072,
      },
      {
        source: 'voice',
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        callCount: 0,
        exactTokens: 0,
        estimatedTokens: 0,
        cacheHitRate: 0,
        estimatedUsd: null,
        estimatedCny: null,
      },
      {
        source: 'surf',
        totalTokens: 3_000,
        inputTokens: 2_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
        callCount: 1,
        exactTokens: 0,
        estimatedTokens: 3_000,
        cacheHitRate: 0,
        estimatedUsd: null,
        estimatedCny: null,
      },
      {
        source: 'companion',
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        callCount: 0,
        exactTokens: 0,
        estimatedTokens: 0,
        cacheHitRate: 0,
        estimatedUsd: null,
        estimatedCny: null,
      },
    ],
    availableSources: ['chat', 'qq', 'surf'],
    pricingTableVersion: '2026-ref-v1',
    backfilling: false,
    updatedAtMs: Date.UTC(2026, 11, 23, 12, 0, 0),
    ...overrides,
  }
}

function makeBaseProps(overrides: Partial<TokenUsagePageProps> = {}): TokenUsagePageProps {
  return {
    t,
    available: true,
    loadOverview: vi.fn(async () => makeSampleOverview()),
    loadDayDetail: vi.fn(async (day: string): Promise<TokenUsageDayDetail> => ({
      day,
      totals: makeSampleOverview().totals,
      byModel: makeSampleOverview().byModel,
      bySource: makeSampleOverview().bySource,
    })),
    subscribeChanges: vi.fn(),
    ...overrides,
  } as TokenUsagePageProps
}

describe('TokenUsagePage & TokenHeatmapGrid', () => {
  it('renders KPIs, 5-tier heatmap cells, keyboard spatial navigation, click day drill-down, breakdown tabs, and cost toggle', async () => {
    const loadOverview = vi.fn(async () => makeSampleOverview())
    const loadDayDetail = vi.fn(async (day: string): Promise<TokenUsageDayDetail> => ({
      day,
      totals: makeSampleOverview().totals,
      byModel: makeSampleOverview().byModel,
      bySource: makeSampleOverview().bySource,
    }))
    render(<TokenUsagePage {...makeBaseProps({ loadOverview, loadDayDetail })} />)

    await waitFor(() => {
      expect(screen.getByText('185.0K')).toBeTruthy()
    })
    expect(screen.getByText('78.6%')).toBeTruthy()
    expect(screen.getByText('连续 3 天')).toBeTruthy()
    expect(screen.getByText('deepseek-chat')).toBeTruthy()
    expect(screen.getByText('¥0.30')).toBeTruthy()

    // Click peak day cell -> loads and displays day drill-down panel with cache write breakdown.
    const peakCell = screen.getByRole('button', { name: /2026-12-23/u })
    fireEvent.click(peakCell)
    await waitFor(() => {
      expect(loadDayDetail).toHaveBeenCalledWith('2026-12-23', expect.any(AbortSignal))
      expect(screen.getByText('2026-12-23 当日明细')).toBeTruthy()
      expect(screen.getAllByText('缓存写入').length).toBeGreaterThanOrEqual(2)
    })

    // Keyboard spatial navigation (ArrowUp moves from 2026-12-23 to 2026-12-22).
    peakCell.focus()
    fireEvent.keyDown(peakCell, { key: 'ArrowUp' })
    const prevCell = screen.getByRole('button', { name: /2026-12-22/u })
    expect(document.activeElement).toBe(prevCell)

    // Switch breakdown tab to Surfaces.
    fireEvent.click(screen.getByRole('tab', { name: '按场景' }))
    expect(screen.getAllByText('桌面对话').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('视频冲浪').length).toBeGreaterThanOrEqual(2)

    // Toggle Estimated Cost off -> switches 4th KPI to active daily average and hides cost column.
    fireEvent.click(screen.getByRole('switch', { name: '参考费用估算' }))
    expect(screen.getByText('活跃日均消耗')).toBeTruthy()

    // Switch range to 90 days triggers query with days: 90.
    fireEvent.click(screen.getByRole('tab', { name: '近 90 天' }))
    await waitFor(() => {
      expect(loadOverview).toHaveBeenCalledWith(
        expect.objectContaining({ days: 90, source: 'all' }),
        expect.any(AbortSignal),
      )
    })
  })

  it('renders unavailable, empty, and error-with-retry states cleanly', async () => {
    const { rerender } = render(<TokenUsagePage {...makeBaseProps({ available: false })} />)
    expect(screen.getByText('Token 统计插件未启用')).toBeTruthy()

    const failingLoad = vi.fn(async () => { throw new Error('boom') })
    rerender(<TokenUsagePage {...makeBaseProps({ available: true, loadOverview: failingLoad })} />)
    await waitFor(() => {
      expect(screen.getByText('暂时无法读取 Token 统计')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(failingLoad).toHaveBeenCalledTimes(2)

    const emptyOverview = makeSampleOverview({
      totals: {
        ...makeSampleOverview().totals,
        totalTokens: 0,
        exactTokens: 0,
        estimatedTokens: 0,
        callCount: 0,
      },
      byModel: [],
    })
    rerender(<TokenUsagePage {...makeBaseProps({ available: true, loadOverview: async () => emptyOverview })} />)
    await waitFor(() => {
      expect(screen.getByText('还没有本地 Token 记录')).toBeTruthy()
    })
  })
})
