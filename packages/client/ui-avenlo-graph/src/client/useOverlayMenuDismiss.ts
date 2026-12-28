/** Shared outside-pointer, Escape capture, and focus restoration hook for portaled graph overlay menus. */
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback, useEffect, useRef, type RefObject } from 'react'

/** Configuration options for {@link useOverlayMenuDismiss}. */
export interface UseOverlayMenuDismissOptions {
  /** Whether the menu surface is currently open and mounted. */
  readonly open: boolean
  /** Ref attached to the portaled menu surface container. */
  readonly menuRef: RefObject<HTMLElement | null>
  /** Optional trigger button ref whose presses stay inside and receive focus on Escape. */
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined
  /** Dismiss callback invoked on outside pointer press or Escape. */
  readonly onClose: (() => void) | undefined
  /** Capture active element on mount and restore focus on Escape/unmount (for canvas context menus). */
  readonly restorePreviousFocus?: boolean | undefined
  /** Optional Escape pre-handler returning `true` when an inner sub-menu consumed the key. */
  readonly onBeforeEscape?: (() => boolean) | undefined
}

/**
 * Unify outside-pointer dismissal (`useDismissOnOutsidePointer`), `Escape` capture, and focus restoration
 * across toolbar dropdowns and canvas context menus.
 * @param options - Open state, menu/trigger refs, close callback, and focus restoration behavior.
 */
export function useOverlayMenuDismiss({
  open,
  menuRef,
  triggerRef,
  onClose,
  restorePreviousFocus = false,
  onBeforeEscape,
}: UseOverlayMenuDismissOptions): void {
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onBeforeEscapeRef = useRef(onBeforeEscape)
  onBeforeEscapeRef.current = onBeforeEscape

  const handleOpenChange = useCallback((nextOpen: boolean): void => {
    if (!nextOpen) onCloseRef.current?.()
  }, [])

  const primaryRef = triggerRef ?? menuRef
  const secondaryRef = triggerRef === undefined ? undefined : menuRef
  useDismissOnOutsidePointer(primaryRef, open && onClose !== undefined, handleOpenChange, secondaryRef)

  useEffect(() => {
    if (!open || onClose === undefined) return
    if (restorePreviousFocus) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    menuRef.current?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (onBeforeEscapeRef.current?.() === true) return
      onCloseRef.current?.()
      const restoreTarget = triggerRef?.current ?? (restorePreviousFocus ? previousFocusRef.current : null)
      if (restoreTarget !== null && restoreTarget.isConnected) {
        restoreTarget.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      if (restorePreviousFocus) {
        const prev = previousFocusRef.current
        const active = document.activeElement
        const shouldRestore = active === null || active === document.body || menuRef.current?.contains(active) === true
        if (prev !== null && prev.isConnected && shouldRestore) {
          prev.focus({ preventScroll: true })
        }
      }
    }
  }, [menuRef, onClose, open, restorePreviousFocus, triggerRef])
}
