/** 图包内部共享的类型判定、文件校验、LRU 缓存、附件校验、安全路径与并发锁原语。 */
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import {
  GRAPH_ATTACHMENT_EXTENSION_PATTERN,
  MAX_GRAPH_ATTACHMENT_BYTES,
  type GraphAttachmentRef,
} from './selection-types.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error
}

/** 过滤 `undefined` 属性，替代零散 `...(x === undefined ? {} : { x })` 展开。 */
export function pickDefined<T extends Record<string, unknown>>(obj: T): {
  [K in keyof T]?: Exclude<T[K], undefined>
} {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

export function lruSet<K, V>(cache: Map<K, V>, maxEntries: number, key: K, value: V): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

export function addToSetBucket<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  let bucket = map.get(key)
  if (bucket === undefined) {
    bucket = new Set()
    map.set(key, bucket)
  }
  bucket.add(value)
}

export function hashBytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function relativePosixPath(cwd: string, target: string): string {
  return relative(resolve(cwd), target).split(sep).join('/')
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

export async function withSortedFileLocks<T>(
  paths: readonly string[],
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const ordered = [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const enter = (index: number): Promise<T> => {
    const target = ordered[index]
    if (target === undefined) return run()
    return withFileLock(target, () => enter(index + 1), signal === undefined ? undefined : { signal })
  }
  return enter(0)
}

export async function lstatOptional(absPath: string) {
  return lstat(absPath).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined
    throw error
  })
}

export async function tryReadRegularFileBytes(
  absPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  const info = await lstatOptional(absPath)
  if (info === undefined || info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined
  const bytes = await readFile(absPath, signal === undefined ? undefined : { signal }).catch((error: unknown) => {
    if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError') || (isErrnoException(error) && error.code === 'ABORT_ERR')) {
      return undefined
    }
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'EACCES' || error.code === 'ENOTDIR')) {
      return undefined
    }
    console.warn('[avenlo-graph] regular file read failed:', error instanceof Error ? error.message : String(error))
    return undefined
  })
  return bytes !== undefined && bytes.byteLength <= maxBytes ? bytes : undefined
}

export async function readCheckedRegularFileBytes(
  absPath: string,
  maxBytes: number,
  messages: { readonly missing: string; readonly nonFile: string; readonly oversized: string },
  signal?: AbortSignal,
): Promise<Buffer> {
  const info = await lstatOptional(absPath)
  if (info === undefined) throw new Error(messages.missing)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(messages.nonFile)
  if (info.size > maxBytes) throw new Error(messages.oversized)
  const bytes = await readFile(absPath, signal === undefined ? undefined : { signal })
  if (bytes.byteLength > maxBytes) throw new Error(messages.oversized)
  return bytes
}

/** 校验工作区相对来源路径（拒绝绝对路径、Windows 盘符、URL 协议及 `..` 段）。 */
export function isSafeRelativeSourcePath(path: string): boolean {
  const trimmed = path.trim()
  if (trimmed === '' || path.includes('\0')) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(trimmed) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return trimmed.split(/[\\/]+/).every(segment => segment !== '..')
}

export function validateAttachmentNameSuffix(
  name: string,
  pattern: RegExp = GRAPH_ATTACHMENT_EXTENSION_PATTERN,
  requireBasename = true,
): string {
  const suffix = pattern.exec(name)?.[0]
  if (
    suffix === undefined
    || name.trim() !== name
    || (requireBasename && name.length === suffix.length)
    || /[\\/:\p{Cc}]/u.test(name)
    || name.length > 200
  ) {
    throw new Error('graph: 不支持此附件文件名。')
  }
  return suffix.toLowerCase()
}

export function parseValidatedGraphAttachmentRef(
  raw: unknown,
  workspaceId: string,
  extPattern: RegExp = GRAPH_ATTACHMENT_EXTENSION_PATTERN,
  requireBasename = true,
): GraphAttachmentRef & { readonly ext: string } {
  if (!isRecord(raw)) throw new Error('graph: 附件引用无效。')
  const { attachmentId, name, objectName, bytes } = raw
  if (typeof attachmentId !== 'string' || typeof name !== 'string' || typeof objectName !== 'string' || typeof bytes !== 'number') {
    throw new Error('graph: 附件引用无效。')
  }
  const aliasPrefix = `avenlo-graph-${workspaceId}-`
  if (!objectName.startsWith(aliasPrefix)) throw new Error('graph: 附件不属于当前工作目录。')
  const ext = validateAttachmentNameSuffix(name, extPattern, requireBasename)
  const alias = objectName.slice(aliasPrefix.length)
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(attachmentId)
    || !Number.isSafeInteger(bytes)
    || bytes < 0
    || bytes > MAX_GRAPH_ATTACHMENT_BYTES
    || !alias.endsWith(ext)
    || !/^[a-f0-9-]{36}$/u.test(alias.slice(0, -ext.length))
  ) {
    throw new Error('graph: 附件引用无效。')
  }
  return { attachmentId, name, objectName, bytes, ext }
}
