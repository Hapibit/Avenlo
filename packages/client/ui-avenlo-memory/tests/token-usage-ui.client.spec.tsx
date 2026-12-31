// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  TokenUsageDayDetail,
  TokenUsageHeatmapCell,
  TokenUsageOverview,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { en, zh, type TokenUsageKey } from '../src/client/usage/token-usage-locales.ts'
import { TokenUsagePage, type TokenUsagePageProps } from '../src/client/usage/TokenUsagePage.tsx'

afterEach(() => {
  vi.useRealTimers()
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
  it('renders aligned KPIs, simplified controls/copy, 5-tier heatmap keyboard navigation, day drill-down, and breakdown tabs', async () => {
    const loadOverview = vi.fn(async () => makeSampleOverview())
    const loadDayDetail = vi.fn(async (day: string): Promise<TokenUsageDayDetail> => ({
      day,
      totals: makeSampleOverview().totals,
      byModel: makeSampleOverview().byModel,
      bySource: makeSampleOverview().bySource,
    }))
    render(<TokenUsagePage {...makeBaseProps({ loadOverview, loadDayDetail })} />)

    await waitFor(() => {
      expect(screen.getByText('18.5 万')).toBeTruthy()
    })
    expect(document.querySelectorAll('h1')).toHaveLength(1)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: '刷新' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '近 90 天' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '近 180 天' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '近 365 天' })).toBeNull()
    expect(screen.queryByText('少')).toBeNull()
    expect(screen.queryByText('多')).toBeNull()
    expect(screen.queryByText('一')).toBeNull()
    expect(screen.queryByText('三')).toBeNull()
    expect(screen.queryByText('五')).toBeNull()
    expect(screen.queryByText('计量口径')).toBeNull()
    expect(screen.queryByText('点击任意日期查看当日模型与场景明细')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Token 活动' })).toBeTruthy()
    expect(screen.queryByText(/最长 .* 天，活跃 .* 天/u)).toBeNull()
    expect(screen.getByRole('tab', { name: '每天' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: '每周' }).getAttribute('aria-selected')).toBe('false')
    expect(screen.getByRole('tab', { name: '累计总量' }).getAttribute('aria-selected')).toBe('false')
    expect(screen.getByRole('columnheader', { name: '模型 / 任务' })).toBeTruthy()
    expect(loadOverview).toHaveBeenCalledWith(
      expect.objectContaining({ days: 365, source: 'all' }),
      expect.any(AbortSignal),
    )
    expect(screen.getByRole('button', { name: 'QQ' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '视频冲浪' })).toBeNull()
    expect(screen.queryByRole('button', { name: '语音通话' })).toBeNull()
    expect(screen.queryByRole('button', { name: '后台陪伴' })).toBeNull()
    expect(document.querySelector('[data-cols="4"]')).not.toBeNull()
    expect(screen.getByText('78.6%')).toBeTruthy()
    expect(screen.getByText('连续 3 天')).toBeTruthy()
    expect(screen.getByText('deepseek-chat')).toBeTruthy()
    expect(screen.getByText('¥0.30')).toBeTruthy()

    // Hovering a daily cell shows the two-line dark tooltip and never renders a duplicate bottom preview line.
    const peakCell = screen.getByRole('button', { name: /2026-12-23/u })
    fireEvent.mouseEnter(peakCell)
    const dailyTooltip = screen.getByRole('tooltip')
    expect(dailyTooltip.textContent).toContain('12月23日')
    expect(dailyTooltip.textContent).toContain('12.8 万 Token')
    expect(screen.queryByText(/预览 2026-12-23/u)).toBeNull()
    fireEvent.mouseLeave(peakCell)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Click peak day cell -> loads and displays day drill-down panel with cache write breakdown.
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
  })

  it('switches across Daily / Weekly / Cumulative dot matrix modes with bottom-up stacking, column highlight, two-line tooltips, and empty composition track', async () => {
    // 3 full Monday-to-Sunday weeks: week 1 = 0, week 2 = 20_000, week 3 = 100_000
    const startUtc = Date.UTC(2026, 9, 12) // 2026-10-12 is a Monday
    const cells: TokenUsageHeatmapCell[] = Array.from({ length: 21 }, (_, i) => {
      const date = new Date(startUtc + i * 86_400_000)
      const day = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
      const tokens = i === 7 ? 20_000 : i === 14 ? 100_000 : 0
      return {
        day,
        totalTokens: tokens,
        inputTokens: tokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        callCount: tokens > 0 ? 1 : 0,
        estimatedTokens: 0,
        level: i === 7 ? 1 : i === 14 ? 4 : 0,
      }
    })
    const overview = makeSampleOverview({
      heatmap: cells,
      availableSources: ['chat', 'qq', 'voice', 'surf'],
    })
    const zeroVoiceOverview = makeSampleOverview({
      sourceFilter: 'voice',
      availableSources: ['chat', 'qq', 'voice', 'surf'],
      heatmap: cells.map(c => ({ ...c, totalTokens: 0, inputTokens: 0, callCount: 0, level: 0 })),
      totals: {
        ...makeSampleOverview().totals,
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        callCount: 0,
        exactTokens: 0,
        estimatedTokens: 0,
      },
      byModel: [],
    })
    const loadOverview = vi.fn<TokenUsagePageProps['loadOverview']>(async query => (
      query.source === 'voice' ? zeroVoiceOverview : overview
    ))
    render(<TokenUsagePage {...makeBaseProps({ loadOverview })} />)

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Token 活动' })).toBeTruthy()
    })

    // Month label sits as the last child of the week column containing Nov 1 (below the 7 dot rows).
    const weekRows = Array.from(document.querySelectorAll('[role="row"]'))
    expect(weekRows[2]?.lastElementChild?.textContent).toBe('11月')

    // Switch to Weekly mode: week totals are 0, 20k (1 dot), 100k (7 dots), bottom-up stacked.
    fireEvent.click(screen.getByRole('tab', { name: '每周' }))
    expect(screen.getByRole('grid').getAttribute('data-activity-mode')).toBe('weekly')
    const weeklyBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-week-start]'))
    expect(weeklyBtns.map(btn => btn.getAttribute('data-filled-dots'))).toEqual(['0', '1', '7'])

    // Bottom-up verification: 1 filled dot fills only the last (7th) dot.
    const secondWeekDots = Array.from(weeklyBtns[1]!.querySelectorAll('[data-filled]'))
    expect(secondWeekDots.map(el => el.getAttribute('data-filled'))).toEqual([
      'false', 'false', 'false', 'false', 'false', 'false', 'true',
    ])

    // Hovering a weekly bar activates full-column highlight and shows weekly two-line tooltip.
    fireEvent.mouseEnter(weeklyBtns[2]!)
    expect(weeklyBtns[2]!.closest('[role="row"]')?.getAttribute('data-col-active')).toBe('true')
    const weeklyTooltip = screen.getByRole('tooltip')
    expect(weeklyTooltip.textContent).toContain('2026年10月26日起的一周')
    expect(weeklyTooltip.textContent).toContain('10 万 Token')
    fireEvent.mouseLeave(weeklyBtns[2]!)
    expect(weeklyBtns[2]!.closest('[role="row"]')?.getAttribute('data-col-active')).toBeNull()

    // Switch to Cumulative mode: prefix sums 0 (0 dots), 20k (1 dot), 120k (7 dots).
    fireEvent.click(screen.getByRole('tab', { name: '累计总量' }))
    expect(screen.getByRole('grid').getAttribute('data-activity-mode')).toBe('cumulative')
    const cumBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-week-start]'))
    expect(cumBtns.map(btn => btn.getAttribute('data-filled-dots'))).toEqual(['0', '1', '7'])
    fireEvent.focus(cumBtns[2]!)
    const cumTooltip = screen.getByRole('tooltip')
    expect(cumTooltip.textContent).toContain('累计至 2026年10月26日起的一周')
    expect(cumTooltip.textContent).toContain('12 万 Token')

    // Switch to a 0-token surface filter: composition bar renders neutral empty track with 0 segments.
    fireEvent.click(screen.getByRole('button', { name: '语音通话' }))
    await waitFor(() => {
      const emptyBar = document.querySelector('[data-empty="true"]')
      expect(emptyBar).not.toBeNull()
      expect(emptyBar?.children).toHaveLength(0)
    })

    // Bilingual English key parity check for the new activity labels & tooltip templates.
    expect(en.heatmapHeading).toBe('Token activity')
    expect(en.activityModeDaily).toBe('Daily')
    expect(en.activityModeWeekly).toBe('Weekly')
    expect(en.activityModeCumulative).toBe('Cumulative')
    expect(en.tooltipWeeklyDate).toBe('Week of {month} {day}, {year}')
    expect(en.tooltipCumulativeDate).toBe('Cumulative through week of {month} {day}, {year}')
  })

  it('distinguishes companion background model kinds, hides empty cost KPI/column, and trims dangling empty Sunday', async () => {
    const startUtc = Date.UTC(2026, 10, 29) // 2026-11-29 is a Sunday
    const cells: TokenUsageHeatmapCell[] = Array.from({ length: 28 }, (_, i) => {
      const date = new Date(startUtc + i * 86_400_000)
      const day = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
      return {
        day,
        totalTokens: i === 27 ? 2000 : 0,
        inputTokens: i === 27 ? 1200 : 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: i === 27 ? 800 : 0,
        reasoningTokens: 0,
        callCount: i === 27 ? 2 : 0,
        estimatedTokens: i === 27 ? 2000 : 0,
        level: i === 27 ? 2 : 0,
      }
    })
    const overview = makeSampleOverview({
      heatmap: cells,
      totals: {
        ...makeSampleOverview().totals,
        cost: { usd: 0, cny: 0, cacheSavedUsd: 0, cacheSavedCny: 0, pricedCoverage: 0 },
      },
      byModel: [
        {
          provider: 'companion-background',
          model: 'companion-diary',
          totalTokens: 1200,
          inputTokens: 800,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 400,
          reasoningTokens: 0,
          callCount: 1,
          exactTokens: 0,
          estimatedTokens: 1200,
          cacheHitRate: 0,
          estimatedUsd: null,
          estimatedCny: null,
        },
        {
          provider: 'companion-background',
          model: 'companion-dayplan',
          totalTokens: 800,
          inputTokens: 400,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 400,
          reasoningTokens: 0,
          callCount: 1,
          exactTokens: 0,
          estimatedTokens: 800,
          cacheHitRate: 0,
          estimatedUsd: null,
          estimatedCny: null,
        },
        {
          provider: 'surf-bilibili',
          model: 'video-surf',
          totalTokens: 500,
          inputTokens: 300,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
          callCount: 1,
          exactTokens: 0,
          estimatedTokens: 500,
          cacheHitRate: 0,
          estimatedUsd: null,
          estimatedCny: null,
        },
      ],
    })
    render(<TokenUsagePage {...makeBaseProps({ loadOverview: async () => overview })} />)

    await waitFor(() => {
      expect(screen.getByText('陪伴日记')).toBeTruthy()
      expect(screen.getByText('今日日程')).toBeTruthy()
      expect(screen.getByText('bilibili')).toBeTruthy()
    })
    expect(screen.getAllByText(zh.companionTaskEstimate)).toHaveLength(2)
    expect(document.querySelector('[data-cols="3"]')).not.toBeNull()
    expect(screen.queryByText('参考费用')).toBeNull()
    expect(screen.queryByText('参考费用估算')).toBeNull()
    expect(screen.queryByRole('button', { name: /2026-11-29/u })).toBeNull()
    expect(screen.getByRole('button', { name: /2026-11-30/u })).toBeTruthy()
  })

  it('renders unavailable, empty, and error-with-retry states cleanly', async () => {
    const { rerender } = render(<TokenUsagePage {...makeBaseProps({ available: false })} />)
    expect(screen.getByText('Token 统计插件未启用')).toBeTruthy()

    const failingLoad = vi.fn(async () => { throw new Error('boom') })
    rerender(<TokenUsagePage {...makeBaseProps({ available: true, loadOverview: failingLoad })} />)
    await waitFor(() => {
      expect(screen.getByText('暂时无法读取 Token 统计')).toBeTruthy()
      expect(screen.getByText('boom')).toBeTruthy()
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

  it('preserves error details in the refresh failure banner and day detail panel', async () => {
    const loadOverview = vi.fn<TokenUsagePageProps['loadOverview']>()
      .mockResolvedValueOnce(makeSampleOverview())
      .mockRejectedValueOnce(new Error('network reset'))
    const loadDayDetail = vi.fn<TokenUsagePageProps['loadDayDetail']>()
      .mockRejectedValueOnce(new Error('sqlite busy'))
    let notifyChanged: (() => void) | undefined
    const subscribeChanges = vi.fn((onChanged: () => void) => { notifyChanged = onChanged })
    render(<TokenUsagePage {...makeBaseProps({ loadOverview, loadDayDetail, subscribeChanges })} />)

    await waitFor(() => {
      expect(screen.getByText('18.5 万')).toBeTruthy()
    })
    act(() => { notifyChanged?.() })
    await waitFor(() => {
      expect(screen.getByText(/network reset/u)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /2026-12-23/u }))
    await waitFor(() => {
      expect(screen.getByText(/sqlite busy/u)).toBeTruthy()
    })
  })

  it('handles sync-thrown missing remote methods, malformed replies, and AbortError without blanking', async () => {
    const syncThrow = vi.fn(() => { throw new Error('getOverview is not a function') })
    const syncSubscribeThrow = vi.fn(() => { throw new Error('watchChanges is not a function') })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { rerender } = render(
        <TokenUsagePage {...makeBaseProps({ loadOverview: syncThrow, subscribeChanges: syncSubscribeThrow })} />,
      )
      await waitFor(() => {
        expect(screen.getByText('暂时无法读取 Token 统计')).toBeTruthy()
        expect(screen.getByText('getOverview is not a function')).toBeTruthy()
      })

      const malformed = vi.fn(async () => JSON.parse('null') as TokenUsageOverview)
      rerender(<TokenUsagePage {...makeBaseProps({ loadOverview: malformed })} />)
      await waitFor(() => {
        expect(screen.getByText('暂时无法读取 Token 统计')).toBeTruthy()
        expect(screen.getByText(zh.errorFallback)).toBeTruthy()
      })

      const aborted = vi.fn(async () => { throw new DOMException('Aborted', 'AbortError') })
      rerender(<TokenUsagePage {...makeBaseProps({ loadOverview: aborted })} />)
      await waitFor(() => {
        expect(screen.getByText('暂时无法读取 Token 统计')).toBeTruthy()
        expect(screen.getByText(zh.errorAborted)).toBeTruthy()
      })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('transitions a permanently pending load to the timeout hint with retry and never blanks on available flip', async () => {
    vi.useFakeTimers()
    const loadOverview = vi.fn<TokenUsagePageProps['loadOverview']>()
      .mockImplementationOnce(() => new Promise<TokenUsageOverview>(() => {}))
      .mockResolvedValueOnce(makeSampleOverview())

    const { rerender } = render(<TokenUsagePage {...makeBaseProps({ available: false, loadOverview })} />)
    expect(screen.getByText(zh.unavailableTitle)).toBeTruthy()

    rerender(<TokenUsagePage {...makeBaseProps({ available: true, loadOverview })} />)
    expect(screen.getByText(zh.loadingTitle)).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(screen.getByText(zh.pendingTimeoutTitle)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.retry }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('18.5 万')).toBeTruthy()
    expect(loadOverview).toHaveBeenCalledTimes(2)
  })

  it('reactively transitions from unavailable to ready via subscribeAvailable without parent rerender', async () => {
    let currentAvailable = false
    const listeners = new Set<() => void>()
    const subscribeAvailable = vi.fn((listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    })
    const loadOverview = vi.fn<TokenUsagePageProps['loadOverview']>(async () => makeSampleOverview())
    const subscribeChanges = vi.fn()

    render(
      <TokenUsagePage
        {...makeBaseProps({
          available: false,
          getAvailable: () => currentAvailable,
          subscribeAvailable,
          loadOverview,
          subscribeChanges,
        })}
      />,
    )

    expect(screen.getByText(zh.unavailableTitle)).toBeTruthy()
    expect(loadOverview).not.toHaveBeenCalled()
    expect(subscribeChanges).not.toHaveBeenCalled()

    act(() => {
      currentAvailable = true
      for (const listener of listeners) listener()
    })

    await waitFor(() => {
      expect(screen.getByText('18.5 万')).toBeTruthy()
    })
    expect(loadOverview).toHaveBeenCalledTimes(1)
    expect(subscribeChanges).toHaveBeenCalledTimes(1)
  })

  it('passes active sourceFilter to loadDayDetail, re-fetches on filter change, and exposes aria-busy during refresh', async () => {
    let resolveFilteredOverview!: (value: TokenUsageOverview) => void
    const filteredPending = new Promise<TokenUsageOverview>((resolve) => {
      resolveFilteredOverview = resolve
    })
    const loadOverview = vi.fn<TokenUsagePageProps['loadOverview']>(async query => (
      query.source === 'qq' ? filteredPending : makeSampleOverview()
    ))
    const loadDayDetail = vi.fn<TokenUsagePageProps['loadDayDetail']>(async (day: string) => ({
      day,
      totals: makeSampleOverview().totals,
      byModel: makeSampleOverview().byModel,
      bySource: makeSampleOverview().bySource,
    }))

    render(<TokenUsagePage {...makeBaseProps({ loadOverview, loadDayDetail })} />)
    await waitFor(() => {
      expect(screen.getByText('18.5 万')).toBeTruthy()
    })

    // Select a day under 'all' -> calls loadDayDetail(day, signal).
    fireEvent.click(screen.getByRole('button', { name: /2026-12-23/u }))
    await waitFor(() => {
      expect(loadDayDetail).toHaveBeenCalledWith('2026-12-23', expect.any(AbortSignal))
    })

    // Switch filter to QQ while day detail is open -> re-fetches day detail with 'qq' and marks main aria-busy.
    fireEvent.click(screen.getByRole('button', { name: 'QQ' }))
    const mainEl = document.querySelector('main')
    expect(mainEl?.getAttribute('aria-busy')).toBe('true')
    await waitFor(() => {
      expect(loadDayDetail).toHaveBeenCalledWith('2026-12-23', expect.any(AbortSignal), 'qq')
    })

    act(() => {
      resolveFilteredOverview(makeSampleOverview({ sourceFilter: 'qq' }))
    })
    await waitFor(() => {
      expect(mainEl?.getAttribute('aria-busy')).toBeNull()
    })
  })

  it('preserves restored TokenUsagePage.module.css dot-matrix variables and responsive layout rules', () => {
    const cssSource = readFileSync(
      resolve(process.cwd(), 'packages/client/ui-avenlo-memory/src/client/usage/TokenUsagePage.module.css'),
      'utf8',
    )
    expect(cssSource).toContain('--dot-w:')
    expect(cssSource).toContain('--dot-h:')
    expect(cssSource).toContain('--dot-gap:')
    expect(cssSource).toContain('container-type: inline-size;')
    expect(cssSource).toContain(".kpiStrip[data-cols='3']")
    expect(cssSource).toContain('.filterTab')
    expect(cssSource).not.toContain('--col-label-6')
  })

  it('hides optional and retired source filter chips on core-only usage and keeps empty copy free of optional extensions', async () => {
    expect(zh.emptyDescription).not.toContain('QQ')
    expect(zh.emptyDescription).not.toContain('语音通话')
    expect(en.emptyDescription).not.toContain('QQ')
    expect(en.emptyDescription).not.toContain('voice call')

    const coreOnlyOverview = makeSampleOverview({
      availableSources: ['chat'],
      bySource: makeSampleOverview().bySource.map(row => (
        row.source === 'chat'
          ? row
          : {
            ...row,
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
          }
      )),
    })

    render(<TokenUsagePage {...makeBaseProps({ loadOverview: async () => coreOnlyOverview })} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '桌面对话' })).toBeTruthy()
    })
    expect(screen.getByRole('button', { name: '全部场景' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'QQ' })).toBeNull()
    expect(screen.queryByRole('button', { name: '语音通话' })).toBeNull()
    expect(screen.queryByRole('button', { name: '视频冲浪' })).toBeNull()
    expect(screen.queryByRole('button', { name: '后台陪伴' })).toBeNull()
  })

  it('formats Chinese token counts strictly with 万 and 亿 units (exact below 1万)', async () => {
    const overview = makeSampleOverview({
      totals: {
        ...makeSampleOverview().totals,
        totalTokens: 1_360_767_289,
      },
      heatmap: [
        {
          day: '2026-11-02',
          totalTokens: 1_360_767_289,
          inputTokens: 1_000_000_000,
          cacheReadTokens: 300_000_000,
          cacheWriteTokens: 0,
          outputTokens: 60_767_289,
          reasoningTokens: 0,
          callCount: 120,
          estimatedTokens: 0,
          level: 4,
        },
        {
          day: '2026-11-03',
          totalTokens: 8_200,
          inputTokens: 8_200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          callCount: 2,
          estimatedTokens: 0,
          level: 1,
        },
      ],
    })
    render(<TokenUsagePage {...makeBaseProps({ loadOverview: async () => overview })} />)
    await waitFor(() => {
      expect(screen.getByText('13.61 亿')).toBeTruthy()
    })

    const yiCell = screen.getByRole('button', { name: /2026-11-02/u })
    fireEvent.mouseEnter(yiCell)
    expect(screen.getByRole('tooltip').textContent).toContain('13.61 亿 Token')
    fireEvent.mouseLeave(yiCell)

    const smallCell = screen.getByRole('button', { name: /2026-11-03/u })
    fireEvent.mouseEnter(smallCell)
    expect(screen.getByRole('tooltip').textContent).toContain('8,200 Token')
  })
})
