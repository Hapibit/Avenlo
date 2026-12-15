/**
 * AbortSignal reason normalization helper ensuring Promise rejections carry genuine `Error` instances.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/abort-error
 */

/**
 * Normalize an `AbortSignal` cancellation reason into an `Error` instance while preserving
 * existing `Error` / `DOMException` objects and maintaining `AbortError` classification for non-Error reasons.
 * @param signal - Optional cancellation signal whose `reason` triggered an abort.
 * @returns Original `Error` reason when present, or a `DOMException` with `name === 'AbortError'`.
 */
export function toAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const message = typeof reason === 'string' && reason.trim().length > 0
    ? reason
    : 'The operation was aborted.'
  return new DOMException(message, 'AbortError')
}
