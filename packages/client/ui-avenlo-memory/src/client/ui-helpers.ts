/** Shared IME composition guard and user-friendly error formatting helpers for memory & companion UI. */

/**
 * Detect whether a keyboard event occurred during an active IME composition session.
 * @param event React or native keyboard event.
 * @returns True when composing (`isComposing` or legacy `keyCode === 229`).
 */
export function isImeComposing(event: {
  readonly isComposing?: boolean | undefined
  readonly keyCode?: number | undefined
  readonly nativeEvent?: { readonly isComposing?: boolean | undefined; readonly keyCode?: number | undefined } | undefined
}): boolean {
  return event.isComposing === true
    || event.nativeEvent?.isComposing === true
    || event.keyCode === 229
    || event.nativeEvent?.keyCode === 229
}

/**
 * Map raw transport/abort exceptions to localized user-facing copy while preserving domain messages.
 * @param error Caught rejection or thrown value.
 * @param fallback Localized fallback copy when no readable message exists or raw transport noise is caught.
 * @returns User-readable error detail string.
 */
export function formatFriendlyMemoryError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const raw = error.message.trim()
  if (raw === '') return fallback
  if (
    /^(?:typeerror:|error:|networkerror|failed\s+to\s+fetch|load\s+failed|network\s+request\s+failed)/iu.test(raw)
    || /\b(?:econnrefused|econnreset|etimedout|timed?\s*out|abort(?:ed|error))\b/iu.test(raw)
  ) {
    return fallback
  }
  return raw
}
