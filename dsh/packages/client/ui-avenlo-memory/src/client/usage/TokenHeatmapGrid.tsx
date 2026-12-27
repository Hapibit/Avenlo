/**
 * GitHub-style calendar heatmap with 5-tier tokenized intensity, roving tabindex 2D arrow-key
 * spatial navigation, accessible hover/focus tooltips, and click-to-drill-down selection.
 */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TokenUsageHeatmapCell } from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  buildHeatmapWeeks,
  cellCacheHitRate,
  formatCompactTokens,
  formatFullTokens,
  formatPercent,
} from './format.ts'
import type { TokenUsageTranslate } from './token-usage-locales.ts'
import css from './TokenUsagePage.module.css'

/** Props for {@link TokenHeatmapGrid}. */
export interface TokenHeatmapGridProps {
  readonly cells: readonly TokenUsageHeatmapCell[]
  readonly selectedDay: string | null
  readonly onSelectDay: (day: string) => void
  readonly t: TokenUsageTranslate
}

const LEGEND_LEVELS: readonly (0 | 1 | 2 | 3 | 4)[] = [0, 1, 2, 3, 4] as const

/**
 * Render the 90/180/365-day calendar activity heatmap with keyboard spatial navigation.
 * @param props - Contiguous daily cells, active selected date, selection callback, and locale binder.
 * @returns Accessible calendar heatmap grid with month axis, weekday labels, and 5-step legend.
 */
export function TokenHeatmapGrid({
  cells,
  selectedDay,
  onSelectDay,
  t,
}: TokenHeatmapGridProps): React.JSX.Element {
  const weeks = useMemo(() => buildHeatmapWeeks(cells), [cells])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const cellIndexByDay = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i]
      if (c !== undefined) map.set(c.day, i)
    }
    return map
  }, [cells])

  const defaultFocusDay = useMemo(() => {
    if (selectedDay !== null && cellIndexByDay.has(selectedDay)) return selectedDay
    return cells[cells.length - 1]?.day ?? null
  }, [selectedDay, cellIndexByDay, cells])

  const [focusedDay, setFocusedDay] = useState<string | null>(defaultFocusDay)
  const [hoveredCell, setHoveredCell] = useState<TokenUsageHeatmapCell | null>(null)
  const userScrolledRef = useRef<boolean>(false)

  useEffect(() => {
    if (focusedDay === null || !cellIndexByDay.has(focusedDay)) {
      setFocusedDay(defaultFocusDay)
    }
  }, [defaultFocusDay, focusedDay, cellIndexByDay])

  const snapLatestIntoView = useCallback((): void => {
    const el = scrollRef.current
    if (el !== null && el.scrollWidth > el.clientWidth) {
      el.scrollLeft = el.scrollWidth - el.clientWidth
    }
  }, [])

  // Auto-scroll right edge (latest weeks) into view on range changes, resize overflow, or selected day.
  useEffect(() => {
    userScrolledRef.current = false
    if (selectedDay !== null) {
      const target = cellRefs.current.get(selectedDay)
      if (target !== undefined && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        return
      }
    }
    snapLatestIntoView()
  }, [cells.length, selectedDay, snapLatestIntoView])

  useEffect(() => {
    const el = scrollRef.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!userScrolledRef.current && selectedDay === null) {
        snapLatestIntoView()
      }
    })
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [selectedDay, snapLatestIntoView])

  const moveFocusToIndex = useCallback((nextIndex: number): boolean => {
    const target = cells[nextIndex]
    if (target === undefined) return false
    setFocusedDay(target.day)
    const button = cellRefs.current.get(target.day)
    if (button !== undefined) {
      button.focus()
      if (typeof button.scrollIntoView === 'function') {
        button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    return true
  }, [cells])

  const handleCellKeyDown = useCallback((day: string, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const currentIdx = cellIndexByDay.get(day)
    if (currentIdx === undefined) return

    let nextIdx: number | null = null
    switch (event.key) {
      case 'ArrowLeft':
        nextIdx = currentIdx - 7
        break
      case 'ArrowRight':
        nextIdx = currentIdx + 7
        break
      case 'ArrowUp':
        nextIdx = currentIdx - 1
        break
      case 'ArrowDown':
        nextIdx = currentIdx + 1
        break
      case 'Home':
        nextIdx = 0
        break
      case 'End':
        nextIdx = cells.length - 1
        break
      default:
        return
    }
    // Preserve native scrolling at grid boundaries when no valid neighbor exists.
    if (nextIdx < 0 || nextIdx >= cells.length) return
    if (moveFocusToIndex(nextIdx)) {
      event.preventDefault()
    }
  }, [cellIndexByDay, cells.length, moveFocusToIndex])

  const activeSummary = useMemo(() => {
    if (hoveredCell !== null) {
      const isSelectedMatch = selectedDay !== null && hoveredCell.day === selectedDay
      return { cell: hoveredCell, mode: isSelectedMatch ? 'selected' as const : 'preview' as const }
    }
    if (selectedDay !== null) {
      const idx = cellIndexByDay.get(selectedDay)
      if (idx !== undefined && cells[idx] !== undefined) {
        return { cell: cells[idx], mode: 'selected' as const }
      }
    }
    return null
  }, [hoveredCell, selectedDay, cellIndexByDay, cells])

  const activeSummaryText = activeSummary === null
    ? t('heatmapHoverHint')
    : t(activeSummary.mode === 'selected' ? 'heatmapSelectedHint' : 'heatmapPreviewHint', {
      day: activeSummary.cell.day,
      tokens: formatFullTokens(activeSummary.cell.totalTokens),
      rate: formatPercent(cellCacheHitRate(activeSummary.cell)),
      calls: activeSummary.cell.callCount,
    })

  return (
    <div className={css.heatmapWrap}>
      <div
        ref={scrollRef}
        className={css.heatmapScroll}
        onScroll={() => { userScrolledRef.current = true }}
      >
        <div className={css.heatmapCanvas}>
          <div className={css.weekdayColumn} aria-hidden="true">
            <span className={css.monthSpacer} />
            <span className={css.weekdayLabel}>{t('weekdayMon')}</span>
            <span className={css.weekdayLabel} />
            <span className={css.weekdayLabel}>{t('weekdayWed')}</span>
            <span className={css.weekdayLabel} />
            <span className={css.weekdayLabel}>{t('weekdayFri')}</span>
            <span className={css.weekdayLabel} />
            <span className={css.weekdayLabel} />
          </div>

          <div
            className={css.weeksTrack}
            role="grid"
            aria-label={t('heatmapAriaLabel')}
          >
            {weeks.map(week => (
              <div key={week.weekKey} className={css.weekColumn} role="row">
                <span className={css.monthLabel} role="presentation" aria-hidden="true">
                  {week.monthLabelKey !== null ? t(week.monthLabelKey) : ''}
                </span>
                {week.slots.map((cell, rowIdx) => {
                  if (cell === null) {
                    return <span key={`${week.weekKey}-pad-${rowIdx}`} className={css.cellPad} role="presentation" aria-hidden="true" />
                  }
                  const isSelected = selectedDay === cell.day
                  const isTabStop = (focusedDay ?? defaultFocusDay) === cell.day
                  const rateStr = formatPercent(cellCacheHitRate(cell))
                  const ariaLabel = cell.totalTokens > 0
                    ? t('heatmapCellAria', {
                      day: cell.day,
                      tokens: formatFullTokens(cell.totalTokens),
                      rate: rateStr,
                      calls: cell.callCount,
                    })
                    : t('heatmapCellZeroAria', { day: cell.day })
                  const tooltipContent = cell.totalTokens > 0
                    ? t('heatmapTooltipActive', {
                      day: cell.day,
                      tokens: formatCompactTokens(cell.totalTokens),
                      rate: rateStr,
                      calls: cell.callCount,
                    })
                    : t('heatmapTooltipZero', { day: cell.day })
                  return (
                    <span key={cell.day} role="gridcell" className={css.gridCellHost}>
                      <Tooltip label={tooltipContent} portal>
                        <button
                          type="button"
                          ref={(node) => {
                            if (node !== null) cellRefs.current.set(cell.day, node)
                            else cellRefs.current.delete(cell.day)
                          }}
                          className={css.cell}
                          data-level={cell.level}
                          data-selected={isSelected ? 'true' : undefined}
                          aria-label={ariaLabel}
                          aria-pressed={isSelected}
                          tabIndex={isTabStop ? 0 : -1}
                          onClick={() => {
                            setFocusedDay(cell.day)
                            onSelectDay(cell.day)
                          }}
                          onFocus={() => {
                            setFocusedDay(cell.day)
                            setHoveredCell(cell)
                          }}
                          onBlur={() => {
                            setHoveredCell(prev => (prev?.day === cell.day ? null : prev))
                          }}
                          onMouseEnter={() => { setHoveredCell(cell) }}
                          onMouseLeave={() => {
                            setHoveredCell(prev => (prev?.day === cell.day ? null : prev))
                          }}
                          onKeyDown={(e) => { handleCellKeyDown(cell.day, e) }}
                        />
                      </Tooltip>
                    </span>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className={css.heatmapFooter}>
        <p className={css.heatmapReadout}>{activeSummaryText}</p>
        <div className={css.legend} aria-hidden="true">
          <span className={css.legendLabel}>{t('heatmapLegendLess')}</span>
          {LEGEND_LEVELS.map(level => (
            <span key={level} className={css.legendSwatch} data-level={level} />
          ))}
          <span className={css.legendLabel}>{t('heatmapLegendMore')}</span>
        </div>
      </div>
    </div>
  )
}
