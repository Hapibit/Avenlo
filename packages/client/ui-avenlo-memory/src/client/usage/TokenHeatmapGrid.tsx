/**
 * Three-mode (`daily` / `weekly` / `cumulative`) 52/53x7 vertical pebble dot matrix with
 * bottom month axis, column vertical highlight, roving tabindex keyboard navigation, and
 * a single portaled arrowless dark two-line tooltip.
 */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TokenUsageHeatmapCell } from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  buildHeatmapWeeks,
  buildWeeklyBarMetrics,
  formatActivityCumulativeDate,
  formatActivityDailyDate,
  formatActivityWeeklyDate,
  formatCompactTokens,
  mondayWeekdayIndex,
} from './format.ts'
import type { TokenUsageTranslate } from './token-usage-locales.ts'
import css from './TokenUsagePage.module.css'

/** Visualization mode for the Token Activity dot matrix. */
export type TokenActivityMode = 'daily' | 'weekly' | 'cumulative'

/** Props for {@link TokenHeatmapGrid}. */
export interface TokenHeatmapGridProps {
  readonly mode: TokenActivityMode
  readonly cells: readonly TokenUsageHeatmapCell[]
  readonly selectedDay: string | null
  readonly onSelectDay: (day: string) => void
  readonly t: TokenUsageTranslate
}

interface ActivityTooltipState {
  readonly title: string
  readonly value: string
  readonly left: number
  readonly top: number
  readonly placement: 'top' | 'bottom'
}

const WEEK_DOT_ROWS = [0, 1, 2, 3, 4, 5, 6] as const

function computeTooltipPosition(anchor: HTMLElement): Pick<ActivityTooltipState, 'left' | 'top' | 'placement'> {
  const rect = anchor.getBoundingClientRect()
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
  const pad = Math.min(110, Math.floor(vw / 2))
  const rawCenter = rect.left + rect.width / 2
  const left = vw > pad * 2 ? Math.max(pad, Math.min(vw - pad, rawCenter)) : rawCenter
  const placement: 'top' | 'bottom' = rect.top < 76 ? 'bottom' : 'top'
  const top = placement === 'top' ? rect.top : rect.bottom
  return { left, top, placement }
}

/**
 * Render the 3-mode (Daily / Weekly / Cumulative) 52/53x7 calendar pebble dot matrix.
 * @param props - Active visualization mode, daily cells, selected day, selection callback, and locale binder.
 * @returns Fixed-height dot matrix with bottom month labels, column highlight, and dark two-line tooltip.
 */
export function TokenHeatmapGrid({
  mode,
  cells,
  selectedDay,
  onSelectDay,
  t,
}: TokenHeatmapGridProps): React.JSX.Element {
  const displayCells = useMemo(() => {
    const first = cells[0]
    if (cells.length >= 28 && first !== undefined && first.totalTokens === 0 && mondayWeekdayIndex(first.day) === 6) {
      return cells.slice(1)
    }
    return cells
  }, [cells])

  const weeks = useMemo(() => buildHeatmapWeeks(displayCells), [displayCells])
  const weeklyBars = useMemo(
    () => (mode === 'daily' ? [] : buildWeeklyBarMetrics(weeks, mode)),
    [weeks, mode],
  )

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const weekRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const cellIndexByDay = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < displayCells.length; i += 1) {
      const c = displayCells[i]
      if (c !== undefined) map.set(c.day, i)
    }
    return map
  }, [displayCells])

  const defaultFocusDay = useMemo(() => {
    if (selectedDay !== null && cellIndexByDay.has(selectedDay)) return selectedDay
    return displayCells[displayCells.length - 1]?.day ?? null
  }, [selectedDay, cellIndexByDay, displayCells])

  const defaultFocusWeek = weeks[weeks.length - 1]?.weekKey ?? null
  const [focusedDay, setFocusedDay] = useState<string | null>(defaultFocusDay)
  const [focusedWeekKey, setFocusedWeekKey] = useState<string | null>(defaultFocusWeek)
  const [activeWeekKey, setActiveWeekKey] = useState<string | null>(null)
  const [tooltip, setTooltip] = useState<ActivityTooltipState | null>(null)
  const userScrolledRef = useRef<boolean>(false)

  useEffect(() => {
    if (focusedDay === null || !cellIndexByDay.has(focusedDay)) {
      setFocusedDay(defaultFocusDay)
    }
  }, [defaultFocusDay, focusedDay, cellIndexByDay])

  useEffect(() => {
    if (focusedWeekKey === null || !weeks.some(w => w.weekKey === focusedWeekKey)) {
      setFocusedWeekKey(defaultFocusWeek)
    }
  }, [defaultFocusWeek, focusedWeekKey, weeks])

  // Clear transient hover/tooltip state when mode or data changes.
  useEffect(() => {
    setActiveWeekKey(null)
    setTooltip(null)
  }, [mode, displayCells])

  const snapLatestIntoView = useCallback((): void => {
    const el = scrollRef.current
    if (el !== null && el.scrollWidth > el.clientWidth) {
      el.scrollLeft = el.scrollWidth - el.clientWidth
    }
  }, [])

  useEffect(() => {
    userScrolledRef.current = false
    if (mode === 'daily' && selectedDay !== null) {
      const target = cellRefs.current.get(selectedDay)
      if (target !== undefined && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        return
      }
    }
    snapLatestIntoView()
  }, [displayCells.length, mode, selectedDay, snapLatestIntoView])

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

  const showTooltipFor = useCallback((anchor: HTMLElement, title: string, tokens: number): void => {
    const pos = computeTooltipPosition(anchor)
    setTooltip({
      title,
      value: t('tooltipTokenCount', { tokens: formatCompactTokens(tokens, t) }),
      ...pos,
    })
  }, [t])

  const hideTooltip = useCallback((): void => {
    setTooltip(null)
  }, [])

  const moveFocusToDayIndex = useCallback((nextIndex: number): boolean => {
    const target = displayCells[nextIndex]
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
  }, [displayCells])

  const handleDayKeyDown = useCallback((day: string, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Escape') {
      hideTooltip()
      return
    }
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
        nextIdx = displayCells.length - 1
        break
      default:
        return
    }
    if (nextIdx < 0 || nextIdx >= displayCells.length) return
    if (moveFocusToDayIndex(nextIdx)) {
      event.preventDefault()
    }
  }, [cellIndexByDay, displayCells.length, hideTooltip, moveFocusToDayIndex])

  const handleWeekKeyDown = useCallback((weekIdx: number, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Escape') {
      setActiveWeekKey(null)
      hideTooltip()
      return
    }
    let nextIdx: number | null = null
    switch (event.key) {
      case 'ArrowLeft':
        nextIdx = weekIdx - 1
        break
      case 'ArrowRight':
        nextIdx = weekIdx + 1
        break
      case 'Home':
        nextIdx = 0
        break
      case 'End':
        nextIdx = weeks.length - 1
        break
      default:
        return
    }
    if (nextIdx < 0 || nextIdx >= weeks.length) return
    const targetWeek = weeks[nextIdx]
    if (targetWeek === undefined) return
    setFocusedWeekKey(targetWeek.weekKey)
    const button = weekRefs.current.get(targetWeek.weekKey)
    if (button !== undefined) {
      button.focus()
      if (typeof button.scrollIntoView === 'function') {
        button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    event.preventDefault()
  }, [hideTooltip, weeks])

  const wrapStyle = {
    '--week-count': String(Math.max(1, weeks.length)),
  } as React.CSSProperties

  const tooltipPortal = tooltip !== null && typeof document !== 'undefined'
    ? createPortal(
      <div
        role="tooltip"
        className={css.activityTooltip}
        data-placement={tooltip.placement}
        style={{ left: `${tooltip.left}px`, top: `${tooltip.top}px` }}
      >
        <span className={css.activityTooltipTitle}>{tooltip.title}</span>
        <span className={css.activityTooltipValue}>{tooltip.value}</span>
      </div>,
      document.body,
    )
    : null

  return (
    <div className={css.heatmapWrap} style={wrapStyle}>
      <div
        ref={scrollRef}
        className={css.heatmapScroll}
        onScroll={() => {
          userScrolledRef.current = true
          hideTooltip()
        }}
      >
        <div className={css.heatmapCanvas}>
          <div
            className={css.weeksTrack}
            role="grid"
            data-activity-mode={mode}
            aria-label={t('heatmapAriaLabel')}
          >
            {weeks.map((week, weekIdx) => {
              const isWeekActive = mode !== 'daily' && activeWeekKey === week.weekKey
              const barMetric = mode === 'daily' ? undefined : weeklyBars[weekIdx]
              return (
                <div
                  key={week.weekKey}
                  className={css.weekColumn}
                  data-col-active={isWeekActive ? 'true' : undefined}
                  role="row"
                >
                  {mode === 'daily'
                    ? week.slots.map((cell, rowIdx) => {
                      if (cell === null) {
                        return (
                          <span
                            key={`${week.weekKey}-pad-${rowIdx}`}
                            className={css.cellPad}
                            role="presentation"
                            aria-hidden="true"
                          />
                        )
                      }
                      const isSelected = selectedDay === cell.day
                      const isTabStop = (focusedDay ?? defaultFocusDay) === cell.day
                      const dateTitle = formatActivityDailyDate(cell.day, t)
                      const tokenText = t('tooltipTokenCount', { tokens: formatCompactTokens(cell.totalTokens, t) })
                      return (
                        <span key={cell.day} role="gridcell" className={css.gridCellHost}>
                          <button
                            type="button"
                            ref={(node) => {
                              if (node !== null) cellRefs.current.set(cell.day, node)
                              else cellRefs.current.delete(cell.day)
                            }}
                            className={css.cell}
                            data-day={cell.day}
                            data-level={cell.level}
                            data-selected={isSelected ? 'true' : undefined}
                            aria-label={`${cell.day} ${dateTitle}，${tokenText}`}
                            aria-pressed={isSelected}
                            tabIndex={isTabStop ? 0 : -1}
                            onClick={() => {
                              setFocusedDay(cell.day)
                              onSelectDay(cell.day)
                            }}
                            onMouseEnter={(e) => {
                              showTooltipFor(e.currentTarget, dateTitle, cell.totalTokens)
                            }}
                            onMouseLeave={hideTooltip}
                            onPointerDown={(e) => {
                              if (e.pointerType === 'touch') hideTooltip()
                            }}
                            onFocus={(e) => {
                              setFocusedDay(cell.day)
                              showTooltipFor(e.currentTarget, dateTitle, cell.totalTokens)
                            }}
                            onBlur={hideTooltip}
                            onKeyDown={(e) => { handleDayKeyDown(cell.day, e) }}
                          />
                        </span>
                      )
                    })
                    : (() => {
                      const totalTokens = barMetric?.totalTokens ?? 0
                      const filledDots = barMetric?.filledDots ?? 0
                      const weekTitle = mode === 'weekly'
                        ? formatActivityWeeklyDate(week.weekStartDay, t)
                        : formatActivityCumulativeDate(week.weekStartDay, t)
                      const tokenText = t('tooltipTokenCount', { tokens: formatCompactTokens(totalTokens, t) })
                      const isTabStop = (focusedWeekKey ?? defaultFocusWeek) === week.weekKey
                      return (
                        <span role="gridcell" className={css.weekBarHost}>
                          <button
                            type="button"
                            ref={(node) => {
                              if (node !== null) weekRefs.current.set(week.weekKey, node)
                              else weekRefs.current.delete(week.weekKey)
                            }}
                            className={css.weekBarBtn}
                            data-week-start={week.weekStartDay}
                            data-filled-dots={filledDots}
                            aria-label={`${weekTitle}，${tokenText}`}
                            tabIndex={isTabStop ? 0 : -1}
                            onMouseEnter={(e) => {
                              setActiveWeekKey(week.weekKey)
                              showTooltipFor(e.currentTarget, weekTitle, totalTokens)
                            }}
                            onMouseLeave={() => {
                              setActiveWeekKey(prev => (prev === week.weekKey ? null : prev))
                              hideTooltip()
                            }}
                            onPointerDown={(e) => {
                              if (e.pointerType === 'touch') {
                                setActiveWeekKey(null)
                                hideTooltip()
                              }
                            }}
                            onFocus={(e) => {
                              setFocusedWeekKey(week.weekKey)
                              setActiveWeekKey(week.weekKey)
                              showTooltipFor(e.currentTarget, weekTitle, totalTokens)
                            }}
                            onBlur={() => {
                              setActiveWeekKey(prev => (prev === week.weekKey ? null : prev))
                              hideTooltip()
                            }}
                            onKeyDown={(e) => { handleWeekKeyDown(weekIdx, e) }}
                          >
                            {WEEK_DOT_ROWS.map((rowIdx) => {
                              const filled = rowIdx >= 7 - filledDots
                              const dotStyle = { '--row-delay': `${(6 - rowIdx) * 16}ms` } as React.CSSProperties
                              return (
                                <span
                                  key={rowIdx}
                                  className={css.barDot}
                                  data-filled={filled ? 'true' : 'false'}
                                  style={dotStyle}
                                  aria-hidden="true"
                                />
                              )
                            })}
                          </button>
                        </span>
                      )
                    })()}
                  <span className={css.monthLabel} role="presentation" aria-hidden="true">
                    {week.monthLabelKey !== null ? t(week.monthLabelKey) : ''}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {tooltipPortal}
    </div>
  )
}
