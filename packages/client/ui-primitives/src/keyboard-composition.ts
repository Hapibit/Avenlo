/** Composition lifetime and keyboard IME guard helpers for client controls. */

/** Minimal DOM or React keyboard event shape inspected for active IME composition. */
export interface ImeComposingEvent {
  readonly isComposing?: boolean | undefined
  readonly keyCode?: number | undefined
  readonly nativeEvent?: {
    readonly isComposing?: boolean | undefined
    readonly keyCode?: number | undefined
  } | undefined
}

/**
 * Check whether a DOM or React keyboard event occurred during an active IME composition session.
 * @param event - DOM or React keyboard event to inspect.
 * @returns True when `isComposing` is active or legacy IME `keyCode === 229` is reported.
 */
export function isImeComposing(event: ImeComposingEvent): boolean {
  return event.isComposing === true
    || event.keyCode === 229
    || event.nativeEvent?.isComposing === true
    || event.nativeEvent?.keyCode === 229
}

/**
 * Observe composition until its closing key is released or consumed.
 * @param document - document whose input events belong to the caller.
 * @returns an event guard and a disposer for all listeners.
 */
export function observeComposition(document: Document): {
  guards(event: KeyboardEvent): boolean
  dispose(): void
} {
  let composing = false
  let ended = false
  const start = (): void => { composing = true }
  const end = (): void => { composing = false; ended = true }
  const release = (): void => { ended = false }
  const blur = (): void => { composing = false; ended = false }
  document.addEventListener('compositionstart', start, true)
  document.addEventListener('compositionend', end, true)
  document.addEventListener('keyup', release, true)
  document.defaultView?.addEventListener('blur', blur)
  return {
    guards: (event) => {
      const guarded = composing || ended || isImeComposing(event)
      ended = false
      return guarded
    },
    dispose: () => {
      document.removeEventListener('compositionstart', start, true)
      document.removeEventListener('compositionend', end, true)
      document.removeEventListener('keyup', release, true)
      document.defaultView?.removeEventListener('blur', blur)
    },
  }
}
