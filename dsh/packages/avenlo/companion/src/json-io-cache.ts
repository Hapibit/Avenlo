/**
 * 搭子持久化 JSON 文件的字节去重原子写入与 stat 校验有界读缓存。
 * 避免字节无变化时重复执行 `writeFileAtomic`，并在外部修改文件时通过 stat 指纹即时失效。
 */
import type { BigIntStats } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { writeFileAtomic, type WriteFileAtomicOptions } from '@deepseek-ai/dsh-atomic-write'

/** 搭子 IO 缓存最大常驻文件路径数。 */
export const COMPANION_IO_CACHE_MAX_ENTRIES = 64

/** Windows NTFS 文件时间戳滴答窗口（25ms），窗口内写入去重前需回读字节防同长同滴答漏写。 */
const WINDOWS_RACY_STAT_WINDOW_NS = 25_000_000n

interface StatFingerprint {
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly ino: bigint
  readonly dev: bigint
}

interface CompanionIoCacheEntry {
  readonly text: string
  readonly bytes: Buffer
  readonly stat: StatFingerprint
  readonly recordedHrNs: bigint
}

/** 搭子持久化 JSON IO 缓存的运行统计快照（供确定性测试与诊断观测）。 */
export interface CompanionIoCacheStats {
  /** 当前缓存中已记录的路径数量（上限 {@link COMPANION_IO_CACHE_MAX_ENTRIES}）。 */
  readonly size: number
  /** 缓存容量上限。 */
  readonly maxEntries: number
  /** 通过 stat 校验直接命中读缓存、跳过 `readFile` 的次数。 */
  readonly readHits: number
  /** 缓存未命中、stat 变化或文件缺失而回源读盘的次数。 */
  readonly readMisses: number
  /** 因磁盘字节完全一致而跳过 `writeFileAtomic` 的次数。 */
  readonly writesElided: number
  /** 实际调用 `writeFileAtomic` 提交落盘的次数。 */
  readonly writesCommitted: number
}

const ioCache = new Map<string, CompanionIoCacheEntry>()
let readHits = 0
let readMisses = 0
let writesElided = 0
let writesCommitted = 0

function normalizeCacheKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function toStatFingerprint(info: {
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly ino: bigint
  readonly dev: bigint
}): StatFingerprint {
  return {
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    ino: info.ino,
    dev: info.dev,
  }
}

function statMatches(left: StatFingerprint, right: StatFingerprint): boolean {
  return left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.ino === right.ino
    && left.dev === right.dev
}

function setBoundedCacheEntry(key: string, entry: CompanionIoCacheEntry): void {
  if (ioCache.has(key)) {
    ioCache.delete(key)
  }
  ioCache.set(key, entry)
  while (ioCache.size > COMPANION_IO_CACHE_MAX_ENTRIES) {
    const oldestKey = ioCache.keys().next().value
    if (oldestKey === undefined) break
    ioCache.delete(oldestKey)
  }
}

function touchCacheEntry(key: string, entry: CompanionIoCacheEntry): void {
  ioCache.delete(key)
  ioCache.set(key, entry)
}

function withinWindowsRacyTick(recordedHrNs: bigint): boolean {
  return process.platform === 'win32'
    && process.hrtime.bigint() - recordedHrNs <= WINDOWS_RACY_STAT_WINDOW_NS
}

function needsPermissionNarrowing(fileMode: bigint, requestedMode: number): boolean {
  if (process.platform === 'win32') return false
  return (requestedMode & 0o077) === 0 && (Number(fileMode) & 0o077) !== 0
}

/**
 * 读取 UTF-8 文本文件并在 `stat()` 指纹（`size`/`mtimeNs`/`ctimeNs`/`ino`/`dev`）未变化时直接命中缓存。
 * 文件不存在时清除对应缓存条目并返回 `undefined`。
 * @param filePath - 目标文件路径。
 * @returns 文件 UTF-8 文本内容；文件缺失时返回 `undefined`。
 */
export async function readTextStatCached(filePath: string): Promise<string | undefined> {
  const key = normalizeCacheKey(filePath)
  let beforeStat: StatFingerprint
  try {
    beforeStat = toStatFingerprint(await stat(filePath, { bigint: true }))
  } catch (error) {
    ioCache.delete(key)
    if (isEnoent(error)) {
      readMisses += 1
      return undefined
    }
    throw error
  }

  const cached = ioCache.get(key)
  if (cached !== undefined && statMatches(cached.stat, beforeStat) && !withinWindowsRacyTick(cached.recordedHrNs)) {
    touchCacheEntry(key, cached)
    readHits += 1
    return cached.text
  }

  let bytes: Buffer
  try {
    bytes = await readFile(filePath)
  } catch (error) {
    ioCache.delete(key)
    if (isEnoent(error)) {
      readMisses += 1
      return undefined
    }
    throw error
  }

  const text = bytes.toString('utf8')
  readMisses += 1

  try {
    const afterStat = toStatFingerprint(await stat(filePath, { bigint: true }))
    if (statMatches(beforeStat, afterStat) && afterStat.size === BigInt(bytes.byteLength)) {
      setBoundedCacheEntry(key, {
        text,
        bytes,
        stat: afterStat,
        recordedHrNs: process.hrtime.bigint(),
      })
    } else {
      ioCache.delete(key)
    }
  } catch {
    ioCache.delete(key)
  }
  return text
}

/**
 * 仅在目标文件缺失、为符号链接、权限过宽或磁盘 UTF-8 字节与待写内容不同时执行 `writeFileAtomic`。
 * 字节完全一致时直接跳过原子写盘，并在每次落盘或回源比对后刷新有界缓存。
 * @param filePath - 目标文件路径。
 * @param serializedText - 待落盘的完整 UTF-8 文本。
 * @param options - 透传给 `writeFileAtomic` 的权限选项（含 `mode` 与可选 `dirMode`）。
 * @returns 实际执行了原子写盘时返回 `true`，因字节一致跳过写盘时返回 `false`。
 */
export async function writeUtf8IfChanged(
  filePath: string,
  serializedText: string,
  options: WriteFileAtomicOptions,
): Promise<boolean> {
  const key = normalizeCacheKey(filePath)
  const nextBytes = Buffer.from(serializedText, 'utf8')
  const nextSize = BigInt(nextBytes.byteLength)

  let existingInfo: BigIntStats | undefined
  try {
    existingInfo = await lstat(filePath, { bigint: true })
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  if (
    existingInfo !== undefined
    && !existingInfo.isSymbolicLink()
    && existingInfo.isFile()
    && existingInfo.size === nextSize
    && !needsPermissionNarrowing(existingInfo.mode, options.mode)
  ) {
    const existingFingerprint = toStatFingerprint(existingInfo)
    const cached = ioCache.get(key)
    if (cached !== undefined && statMatches(cached.stat, existingFingerprint)) {
      if (cached.bytes.equals(nextBytes)) {
        if (!withinWindowsRacyTick(cached.recordedHrNs)) {
          touchCacheEntry(key, cached)
          writesElided += 1
          return false
        }
        try {
          const diskBytes = await readFile(filePath)
          if (diskBytes.equals(nextBytes)) {
            touchCacheEntry(key, cached)
            writesElided += 1
            return false
          }
        } catch (error) {
          if (!isEnoent(error)) throw error
        }
      }
    } else {
      try {
        const diskBytes = await readFile(filePath)
        if (diskBytes.equals(nextBytes)) {
          try {
            const afterInfo = await lstat(filePath, { bigint: true })
            if (!afterInfo.isSymbolicLink() && afterInfo.isFile()) {
              const afterFingerprint = toStatFingerprint(afterInfo)
              if (statMatches(existingFingerprint, afterFingerprint)) {
                setBoundedCacheEntry(key, {
                  text: serializedText,
                  bytes: nextBytes,
                  stat: afterFingerprint,
                  recordedHrNs: process.hrtime.bigint(),
                })
              }
            }
          } catch {
            ioCache.delete(key)
          }
          writesElided += 1
          return false
        }
      } catch (error) {
        if (!isEnoent(error)) throw error
      }
    }
  }

  await writeFileAtomic(filePath, nextBytes, options)
  writesCommitted += 1

  try {
    const committedInfo = await stat(filePath, { bigint: true })
    if (committedInfo.size === nextSize) {
      setBoundedCacheEntry(key, {
        text: serializedText,
        bytes: nextBytes,
        stat: toStatFingerprint(committedInfo),
        recordedHrNs: process.hrtime.bigint(),
      })
    } else {
      ioCache.delete(key)
    }
  } catch {
    ioCache.delete(key)
  }
  return true
}

/**
 * 主动淘汰单个路径的 IO 缓存条目（用于显式删除文件后的即时一致性清理）。
 * @param filePath - 已删除或需立即失效的文件路径。
 */
export function invalidateCompanionIoCachePath(filePath: string): void {
  ioCache.delete(normalizeCacheKey(filePath))
}

/**
 * 清空搭子持久化 JSON IO 缓存并重置统计计数（供确定性测试隔离使用）。
 */
export function clearCompanionIoCache(): void {
  ioCache.clear()
  readHits = 0
  readMisses = 0
  writesElided = 0
  writesCommitted = 0
}

/**
 * 返回搭子持久化 JSON IO 缓存的当前容量与读写去重统计快照。
 * @returns 包含条目数、上限及读写命中/去重计数的只读对象。
 */
export function getCompanionIoCacheStats(): CompanionIoCacheStats {
  return {
    size: ioCache.size,
    maxEntries: COMPANION_IO_CACHE_MAX_ENTRIES,
    readHits,
    readMisses,
    writesElided,
    writesCommitted,
  }
}
