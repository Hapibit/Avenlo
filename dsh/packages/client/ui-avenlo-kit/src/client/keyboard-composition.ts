/** Composition lifetime and keyboard IME guard helpers for client controls. */
export { observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'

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
