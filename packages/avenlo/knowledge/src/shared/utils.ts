/**
 * Small type-safe object & runtime guard helpers shared across knowledge modules.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/shared/utils
 */

/** Narrow unknown input to a non-null, non-array object record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Matches ASCII control characters (`0x00–0x1F` and `0x7F`) rejected in endpoint URLs. */
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u

/** Verify that a URL uses an exact canonical literal loopback authority (`localhost`, `127.0.0.1`, or `[::1]`). */
export function hasCanonicalLoopbackAuthority(rawUrl: string): boolean {
  const schemeSep = rawUrl.indexOf('://')
  if (schemeSep < 0) return false
  const rest = rawUrl.slice(schemeSep + 3)
  const authorityEnd = rest.search(/[/?#]/u)
  const authority = (authorityEnd < 0 ? rest : rest.slice(0, authorityEnd)).toLowerCase()
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(authority)
}

/** Build a shallow object omitting keys whose value is `undefined` (friendly to `exactOptionalPropertyTypes`). */
export function pickDefined<T extends object>(source: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Partial<{ [K in keyof T]: Exclude<T[K], undefined> }> = {}
  for (const key of Object.keys(source) as Array<keyof T>) {
    const value = source[key]
    if (value !== undefined) {
      out[key] = value as Exclude<T[typeof key], undefined>
    }
  }
  return out
}

/**
 * Run an async worker across `items` with bounded concurrency while keeping deterministic output order
 * and settling all in-flight tasks before rethrowing the lowest-index failure.
 * @param items - Input items to process.
 * @param concurrency - Maximum simultaneous in-flight workers (`>= 1`).
 * @param signal - Optional cancellation signal checked before each task start.
 * @param worker - Async worker returning a result for each item.
 * @returns Results matching the exact order of `items`.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const failures: unknown[] = new Array<unknown>(items.length)
  const failed = new Uint8Array(items.length)
  const failureState = { hasFailure: false }
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (!failureState.hasFailure) {
      const idx = nextIndex
      if (idx >= items.length) return
      nextIndex += 1
      const item = items[idx]
      if (item === undefined) continue
      try {
        signal?.throwIfAborted()
        results[idx] = await worker(item)
      } catch (error) {
        failureState.hasFailure = true
        failed[idx] = 1
        failures[idx] = error
        return
      }
    }
  }))
  for (let i = 0; i < failed.length; i += 1) {
    if (failed[i] === 1) throw failures[i]
  }
  signal?.throwIfAborted()
  return results
}
