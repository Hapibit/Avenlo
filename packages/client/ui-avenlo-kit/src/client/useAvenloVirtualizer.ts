/** Shared threshold-gated list virtualization hook wrapping `@tanstack/react-virtual`. */
import { useCallback, useMemo } from 'react'
import {
  defaultRangeExtractor,
  observeElementRect,
  useVirtualizer,
  type Range,
  type Rect,
  type ScrollToOptions,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual'

/** Configuration options for {@link useAvenloVirtualizer}. */
export interface UseAvenloVirtualizerOptions<TScrollElement extends Element = HTMLElement> {
  /** Total number of items in the list. */
  readonly count: number
  /** Accessor returning the scrolling container element, or `null` before mount. */
  readonly getScrollElement: () => TScrollElement | null
  /** Estimated pixel height for item at `index`. */
  readonly estimateSize: (index: number) => number
  /** Item count threshold above which virtualization activates (default `40`). */
  readonly threshold?: number | undefined
  /** Extra items rendered before and after the visible viewport (default `8`). */
  readonly overscan?: number | undefined
  /** Initial viewport height in pixels before real layout measurement (default `600`). */
  readonly initialViewportHeight?: number | undefined
  /** Optional indices that must remain mounted even when scrolled out of the visible window. */
  readonly keepMountedIndices?: readonly number[] | undefined
}

/** Reactive virtualization state and controls returned by {@link useAvenloVirtualizer}. */
export interface AvenloVirtualizerResult {
  /** `true` when `count > threshold` and virtual windowing is active; `false` for flat semantic rendering. */
  readonly enabled: boolean
  /** Total estimated/measured scroll height in pixels (`0` when disabled). */
  readonly totalSize: number
  /** Currently mounted virtual items (`[]` when disabled). */
  readonly virtualItems: readonly VirtualItem[]
  /** Ref callback measuring dynamic item heights when ResizeObserver is available. */
  readonly measureElement: (node: Element | null) => void
  /** Imperatively scroll the container so `index` is visible (no-op when disabled). */
  readonly scrollToIndex: (index: number, options?: ScrollToOptions) => void
}

const EMPTY_VIRTUAL_ITEMS: readonly VirtualItem[] = []

function supportsResizeObserver(): boolean {
  return typeof window !== 'undefined' && typeof Reflect.get(window, 'ResizeObserver') === 'function'
}

/**
 * Virtualize long lists above a configurable threshold while leaving short lists as flat semantic DOM.
 * Safely guards `ResizeObserver` availability and merges any pinned `keepMountedIndices` into the visible range.
 * @param options - List count, scroll container accessor, size estimator, threshold, overscan, and pinned indices.
 * @returns Virtualization status, total size, visible virtual items, element measurer, and `scrollToIndex`.
 */
export function useAvenloVirtualizer<TScrollElement extends Element = HTMLElement>(
  options: UseAvenloVirtualizerOptions<TScrollElement>,
): AvenloVirtualizerResult {
  const {
    count,
    getScrollElement,
    estimateSize,
    threshold = 40,
    overscan = 8,
    initialViewportHeight = 600,
    keepMountedIndices,
  } = options
  const enabled = count > threshold
  const hasResizeObserver = supportsResizeObserver()

  const safeObserveElementRect = useCallback(
    (instance: Virtualizer<TScrollElement, Element>, cb: (rect: Rect) => void): (() => void) | undefined => {
      const emitRect = (rect: Rect): void => {
        cb({
          width: rect.width,
          height: rect.height > 0 ? rect.height : initialViewportHeight,
        })
      }
      if (hasResizeObserver) {
        return observeElementRect(instance, emitRect)
      }
      const element = instance.scrollElement
      if (element === null) return undefined
      const rect = element.getBoundingClientRect()
      emitRect({
        width: rect.width > 0 ? Math.round(rect.width) : 0,
        height: rect.height > 0 ? Math.round(rect.height) : 0,
      })
      return undefined
    },
    [hasResizeObserver, initialViewportHeight],
  )

  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      const base = defaultRangeExtractor(range)
      if (keepMountedIndices === undefined || keepMountedIndices.length === 0) {
        return base
      }
      const merged = new Set<number>(base)
      for (const index of keepMountedIndices) {
        if (Number.isInteger(index) && index >= 0 && index < range.count) {
          merged.add(index)
        }
      }
      if (merged.size === base.length) return base
      return [...merged].sort((left, right) => left - right)
    },
    [keepMountedIndices],
  )

  const initialRect = useMemo<Rect>(
    () => ({ width: 0, height: initialViewportHeight }),
    [initialViewportHeight],
  )

  const virtualizer = useVirtualizer<TScrollElement, Element>({
    count: enabled ? count : 0,
    enabled,
    getScrollElement,
    estimateSize,
    overscan,
    initialRect,
    rangeExtractor,
    observeElementRect: safeObserveElementRect,
  })

  const measureElement = useCallback(
    (node: Element | null): void => {
      if (!enabled || !hasResizeObserver) return
      if (node !== null && node.getBoundingClientRect().height <= 0) return
      virtualizer.measureElement(node)
    },
    [enabled, hasResizeObserver, virtualizer],
  )

  const scrollToIndex = useCallback(
    (index: number, options?: ScrollToOptions): void => {
      if (!enabled) return
      virtualizer.scrollToIndex(index, options)
    },
    [enabled, virtualizer],
  )

  return {
    enabled,
    totalSize: enabled ? virtualizer.getTotalSize() : 0,
    virtualItems: enabled ? virtualizer.getVirtualItems() : EMPTY_VIRTUAL_ITEMS,
    measureElement,
    scrollToIndex,
  }
}
