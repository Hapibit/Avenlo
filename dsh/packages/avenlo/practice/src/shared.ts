/** 实践保护包内部共享的基础判定、去空展开、错误码、并发映射与扫描忽略表。 */

export const SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'dist', '.next', '.vite', 'coverage',
  'target', 'build', 'out', '.turbo', '.cache', '__pycache__',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.gradle',
  '.nuxt', '.svelte-kit', '.parcel-cache', '.tox',
])

/** Maximum UTF-8 file size (1 MiB) read synchronously during practice boundary checks. */
export const MAX_PRACTICE_SYNC_READ_BYTES = 1_048_576

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

export function pickDefined<T extends Record<string, unknown>>(obj: T): {
  [K in keyof T]?: Exclude<T[K], undefined>
} {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

export function toPosixSlashes(rawPath: string): string {
  return rawPath.replaceAll('\\', '/')
}

export function lruSet<K, V>(cache: Map<K, V>, maxEntries: number, key: K, value: V): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

export function addBoundedSet<T>(set: Set<T>, maxEntries: number, value: T): void {
  if (!set.has(value) && set.size >= maxEntries) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

const wordBoundaryRegexCache = new Map<string, RegExp>()

export function getWordBoundaryRegex(symbol: string): RegExp {
  const cached = wordBoundaryRegexCache.get(symbol)
  if (cached !== undefined) {
    lruSet(wordBoundaryRegexCache, 256, symbol, cached)
    return cached
  }
  const regex = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'u')
  lruSet(wordBoundaryRegexCache, 256, symbol, regex)
  return regex
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      const item = items[idx]
      if (item !== undefined) results[idx] = await worker(item, idx)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}
