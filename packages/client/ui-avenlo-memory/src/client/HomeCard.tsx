/** UI structure copied from dsh-dafeiyu-home@1.3.4 client.js Card/Field
 * (2412–2460). Copyright (c) 2026 xingzhu, MIT. Runtime IO is not copied.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './MemoryEntry.module.css'

interface IndicatorRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly animated: boolean
  readonly stretching: boolean
}

const ZERO_RECT: IndicatorRect = { left: 0, top: 0, width: 0, height: 0, animated: false, stretching: false }

function useSlidingRect(
  containerRef: RefObject<HTMLElement | null>,
  activeSelector: string,
  dependencyKey: string | number,
): IndicatorRect {
  const [rect, setRect] = useState<IndicatorRect>(ZERO_RECT)
  const measuredOnceRef = useRef(false)
  const stretchTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (stretchTimerRef.current !== null) {
      window.clearTimeout(stretchTimerRef.current)
      stretchTimerRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const measure = (animate: boolean): void => {
      const target = container.querySelector<HTMLElement>(activeSelector)
      if (target === null) {
        setRect(prev => (prev.width === 0 ? prev : ZERO_RECT))
        return
      }
      const nextLeft = target.offsetLeft
      const nextTop = target.offsetTop
      const nextWidth = target.offsetWidth
      const nextHeight = target.offsetHeight
      if (nextWidth <= 0 || nextHeight <= 0) return
      const shouldAnimate = animate && measuredOnceRef.current
      measuredOnceRef.current = true
      setRect((prev) => {
        if (
          prev.left === nextLeft
          && prev.top === nextTop
          && prev.width === nextWidth
          && prev.height === nextHeight
          && prev.animated === shouldAnimate
        ) {
          return prev
        }
        const horizontalTravel = shouldAnimate && Math.abs(prev.left - nextLeft) > 4
        if (horizontalTravel) {
          if (stretchTimerRef.current !== null) window.clearTimeout(stretchTimerRef.current)
          stretchTimerRef.current = window.setTimeout(() => {
            stretchTimerRef.current = null
            setRect(current => (current.stretching ? { ...current, stretching: false } : current))
          }, 180)
        }
        return {
          left: nextLeft,
          top: nextTop,
          width: nextWidth,
          height: nextHeight,
          animated: shouldAnimate,
          stretching: horizontalTravel,
        }
      })
    }

    measure(true)
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      measure(false)
    })
    observer.observe(container)
    return () => { observer.disconnect() }
  }, [containerRef, activeSelector, dependencyKey])

  useEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const onResize = (): void => {
      const target = container.querySelector<HTMLElement>(activeSelector)
      if (target === null || target.offsetWidth <= 0 || target.offsetHeight <= 0) return
      const nextLeft = target.offsetLeft
      const nextTop = target.offsetTop
      const nextWidth = target.offsetWidth
      const nextHeight = target.offsetHeight
      setRect((prev) => {
        if (
          prev.left === nextLeft
          && prev.top === nextTop
          && prev.width === nextWidth
          && prev.height === nextHeight
          && !prev.animated
          && !prev.stretching
        ) {
          return prev
        }
        return {
          left: nextLeft,
          top: nextTop,
          width: nextWidth,
          height: nextHeight,
          animated: false,
          stretching: false,
        }
      })
    }
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize) }
  }, [containerRef, activeSelector])

  return rect
}

/**
 * Render the reference plugin's bordered card and trailing header content.
 * @param props - Visible heading, optional header content and card body.
 * @returns A named section with the original Card structure.
 */
export function HomeCard({ title, subtitle, extra, children, className }: {
  title: string
  subtitle?: ReactNode
  extra?: ReactNode
  children: ReactNode
  className?: string
}) {
  return <section className={[css.homeCard, className ?? ''].join(' ')} aria-label={title}>
    <div className={css.homeCardHeader}>
      <div className={css.homeCardTitleGroup}>
        <h2>{title}</h2>
        {subtitle !== undefined && subtitle !== null && <p className={css.homeCardSubtitle}>{subtitle}</p>}
      </div>
      {extra && <span className={css.homeCardExtra}>{extra}</span>}
    </div>
    {children}
  </section>
}

/** Keep form controls mounted across disclosure toggles, including unfinished edits and validation. */
export function SettingsSection({ title, status, action, unsaved, children }: {
  title: string
  status?: ReactNode
  action?: ReactNode
  unsaved?: string | undefined
  children: ReactNode
}) {
  const hasAction = action !== undefined
  return <section className={css.settingsSection} aria-label={title}>
    <div className={css.settingsSectionWrap} data-has-action={hasAction ? 'true' : undefined}>
      <details className={css.settingsDetails}>
        <summary className={css.settingsSummary}>
          <span className={css.settingsSectionTitle}>
            {title}
            {unsaved && <span className={css.unsavedMark} role="img" aria-label={unsaved} />}
          </span>
          <span className={css.settingsSummaryEnd}>
            {status !== undefined && <span className={css.settingsSectionStatus}>{status}</span>}
            <span className={css.settingsChevron} aria-hidden="true">
              <IconChevronDownOutlineRegular size={16} />
            </span>
          </span>
        </summary>
        <div className={css.settingsFields}>{children}</div>
      </details>
      {hasAction && (
        <div className={css.settingsSectionAside}>
          {action}
        </div>
      )}
    </div>
  </section>
}

/**
 * Keep the reference Field's label, input and muted hint together.
 * @param props - Label, optional help text and the original controlled input.
 * @returns The same vertical field grouping without a second value owner.
 */
export function HomeField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className={css.homeField}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

/**
 * 移植原件StyleTab的档位按钮，使用原生单选保证键盘选择和唯一选中语义。
 * @param props - 可见标签、说明、当前值及写入现有草稿的回调。
 * @returns 无独立状态的档位组；禁用时不产生配置变更。
 */
export function HomeChoices<Value extends string | number>({ label, hint, value, items, disabled, onChange, className }: {
  label: string
  hint?: string | undefined
  value: Value
  items: readonly { value: Value; label: string }[]
  disabled: boolean
  onChange: (value: Value) => void
  className?: string | undefined
}) {
  const id = useId()
  const rowRef = useRef<HTMLDivElement>(null)
  const indicator = useSlidingRect(rowRef, '[data-selected="true"]', String(value))
  const hasIndicator = indicator.width > 0
  const hasHint = hint !== undefined && hint !== ''
  return <fieldset className={className === undefined ? css.homeChoices : `${css.homeChoices} ${className}`} disabled={disabled}>
    <legend>{label}{hasHint && <> <small id={`${id}-hint`}>{hint}</small></>}</legend>
    <div ref={rowRef} className={css.homeChoiceRow} role="radiogroup" aria-label={label} {...(hasHint ? { 'aria-describedby': `${id}-hint` } : {})} data-has-indicator={hasIndicator ? 'true' : undefined}>
      <span
        className={css.choiceIndicator}
        data-choice-indicator=""
        data-animated={indicator.animated ? 'true' : 'false'}
        data-stretching={indicator.stretching ? 'true' : undefined}
        aria-hidden="true"
        style={{
          transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`,
          width: `${indicator.width}px`,
          height: `${indicator.height}px`,
          opacity: hasIndicator ? 1 : 0,
        }}
      />
      {items.map(item => <label
        key={item.value} className={css.homeChoiceItem} data-selected={value === item.value}
      >
        <input type="radio" name={id} checked={value === item.value} value={item.value} onChange={() => { onChange(item.value) }} />
        <span>{item.label}</span>
      </label>)}
    </div>
  </fieldset>
}

/**
 * Copy PanelHeader's compact wrapped navigation while retaining keyboard tab semantics.
 * @param props - Named tabs, current value, selection callback and an optional caller-scoped class.
 * @returns The reference tab bar, without a separate state owner.
 */
export function HomeTabs<Value extends string>({ label, value, items, onChange, className }: {
  label: string
  value: Value | null
  items: readonly { value: Value; label: string; id: string; panelId: string; dirty?: boolean | undefined }[]
  onChange: (value: Value) => void
  className?: string | undefined
}) {
  const navRef = useRef<HTMLDivElement>(null)
  const indicator = useSlidingRect(navRef, '[role="tab"][aria-selected="true"]', `${value ?? ''}:${items.map(i => i.value).join(',')}`)
  const hasIndicator = indicator.width > 0
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowRight' ? (index + 1) % items.length : event.key === 'ArrowLeft' ? (index + items.length - 1) % items.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined
    const item = next === undefined ? undefined : items[next]
    if (next === undefined || item === undefined) return
    event.preventDefault(); event.stopPropagation()
    onChange(item.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }
  return <div ref={navRef} className={className === undefined ? css.homeTabs : `${css.homeTabs} ${className}`} role="tablist" aria-label={label} data-has-indicator={hasIndicator ? 'true' : undefined}>
    <span
      className={css.tabIndicator}
      data-tab-indicator=""
      data-animated={indicator.animated ? 'true' : 'false'}
      data-stretching={indicator.stretching ? 'true' : undefined}
      aria-hidden="true"
      style={{
        transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`,
        width: `${indicator.width}px`,
        height: `${indicator.height}px`,
        opacity: hasIndicator ? 1 : 0,
      }}
    />
    {items.map((item, index) => <button
      key={item.value} type="button" role="tab" id={item.id} aria-controls={item.panelId} aria-selected={value === item.value}
      data-dirty={item.dirty === true ? 'true' : undefined}
      tabIndex={value === item.value || (value === null && index === 0) ? 0 : -1}
      onClick={() => { onChange(item.value) }}
      onKeyDown={(event) => { keyDown(event, index) }}
    >
      {item.label}
      {item.dirty === true && <span className={css.unsavedMark} data-tab-dirty="true" aria-hidden="true" />}
    </button>)}
  </div>
}
