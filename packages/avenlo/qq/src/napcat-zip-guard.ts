/**
 * Fail-closed ZIP central-directory inspector and post-extraction filesystem security verifier
 * for local NapCat archive and directory imports.
 * Enforces entry count, nesting depth, uncompressed byte limits (2 GiB), NTFS ADS (`:`) &
 * trailing dot/space rejection, Windows reserved device bans, and symlink rejection.
 *
 * @module packages/avenlo/qq/src/napcat-zip-guard.ts
 */

import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertInside,
  NapCatInstallError,
  validateZipEntryNames,
} from './napcat-provisioner-helpers.ts'

/** Maximum file/entry count permitted during local ZIP or directory import. */
export const MAX_LOCAL_COPY_FILES = 20_000
/** Maximum relative directory nesting depth permitted during local import. */
export const MAX_LOCAL_COPY_DEPTH = 24
/** Maximum total uncompressed / extracted byte size permitted during local import (2 GiB). */
export const MAX_LOCAL_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024
/** Windows reserved DOS device names (including CONIN$/CONOUT$, COM0/LPT0, and superscripts). */
export const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024
const EOCD_SEARCH_TAIL = 65_557
const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_TYPE = 0o120000

/**
 * Validate every path segment of a local source path for `..`, NTFS ADS (`:`), trailing dots/spaces,
 * and Windows reserved device names.
 * @param rawPath - Unquoted raw local path string.
 */
export function assertNoUnsafePathSegments(rawPath: string): void {
  const segments = rawPath.split(/[\\/]+/u).filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? ''
    if (i === 0 && /^[A-Za-z]:$/u.test(seg)) continue
    if (seg === '..') {
      throw new NapCatInstallError('本地路径不能包含上级目录穿越（..）', {
        stage: 'prepare',
        code: 'LOCAL_PATH_UNSAFE',
      })
    }
    if (seg.includes(':')) {
      throw new NapCatInstallError(`本地路径包含非法冒号或备用数据流，拒绝访问：${seg}`, {
        stage: 'prepare',
        code: 'LOCAL_PATH_UNSAFE',
      })
    }
    if (/[. ]$/u.test(seg)) {
      throw new NapCatInstallError(`本地路径包含非法结尾点号或空格，拒绝访问：${seg}`, {
        stage: 'prepare',
        code: 'LOCAL_PATH_UNSAFE',
      })
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      throw new NapCatInstallError(`本地路径包含受限设备名，拒绝访问：${seg}`, {
        stage: 'prepare',
        code: 'LOCAL_PATH_UNSAFE',
      })
    }
  }
}

/**
 * Validate an archive entry name list against count, depth, zip-slip, NTFS ADS (`:`),
 * trailing dots/spaces, control bytes, Windows reserved device names, and destination containment.
 * @param entries - Archive entry paths.
 * @param destRoot - Managed staging directory root.
 */
export function assertSafeZipEntriesStrict(entries: readonly string[], destRoot: string): void {
  if (entries.length > MAX_LOCAL_COPY_FILES) {
    throw new NapCatInstallError(`压缩包条目数超出上限（最多 ${MAX_LOCAL_COPY_FILES} 项），拒绝解压`, {
      stage: 'extract',
      code: 'ZIP_BOMB_LIMIT',
      targetDir: destRoot,
    })
  }
  validateZipEntryNames(entries)
  for (const raw of entries) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/[\x00-\x1f\x7f]/u.test(trimmed)) {
      throw new NapCatInstallError(`压缩包包含非法控制字符条目，拒绝解压：${trimmed}`, {
        stage: 'extract',
        code: 'LOCAL_PATH_UNSAFE',
      })
    }
    const normalized = trimmed.replace(/\\/gu, '/')
    const segments = normalized.split('/').filter(Boolean)
    if (segments.length > MAX_LOCAL_COPY_DEPTH) {
      throw new NapCatInstallError(`压缩包目录层级超过 ${MAX_LOCAL_COPY_DEPTH} 层，拒绝解压：${trimmed}`, {
        stage: 'extract',
        code: 'ZIP_BOMB_LIMIT',
      })
    }
    for (const seg of segments) {
      if (seg.includes(':') || /[. ]$/u.test(seg)) {
        throw new NapCatInstallError(`压缩包包含非法流名或结尾点号/空格条目，拒绝解压：${trimmed}`, {
          stage: 'extract',
          code: 'LOCAL_PATH_UNSAFE',
        })
      }
      if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
        throw new NapCatInstallError(`压缩包包含受限设备名条目，拒绝解压：${trimmed}`, {
          stage: 'extract',
          code: 'LOCAL_PATH_UNSAFE',
        })
      }
    }
    assertInside(destRoot, join(destRoot, normalized))
  }
}

function readBufferAt(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  let totalRead = 0
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead)
    if (n <= 0) break
    totalRead += n
  }
  if (totalRead !== length) {
    throw new NapCatInstallError('所选 ZIP 压缩包结构不完整，拒绝解压', {
      stage: 'prepare',
      code: 'INVALID_ZIP_MAGIC',
    })
  }
  return buf
}

function parseZip64UncompressedSize(
  extra: Buffer,
  uncompressed32: number,
  compressed32: number,
): number {
  let pos = 0
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos)
    const dataSize = extra.readUInt16LE(pos + 2)
    pos += 4
    if (pos + dataSize > extra.length) break
    if (headerId === 0x0001) {
      let fieldOff = pos
      if (uncompressed32 === 0xffffffff) {
        if (fieldOff + 8 > pos + dataSize) break
        const val = extra.readBigUInt64LE(fieldOff)
        return val > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(val)
      }
      if (compressed32 === 0xffffffff) fieldOff += 8
      void fieldOff
      break
    }
    pos += dataSize
  }
  return uncompressed32
}

/**
 * Inspect a local `.zip` archive's Central Directory directly (fail-closed) before extraction,
 * rejecting ZIP bombs (entry count, depth, or total uncompressed size > 2 GiB), Unix symlinks,
 * NTFS ADS (`:`), and unsafe entry names.
 * @param filePath - Validated local `.zip` file path.
 * @param destRoot - Managed staging directory root for containment checks.
 * @returns Parsed entry names and total declared uncompressed size.
 */
export function inspectZipCentralDirectory(
  filePath: string,
  destRoot: string,
): { readonly entries: readonly string[]; readonly totalUncompressedBytes: number } {
  const fileSize = statSync(filePath).size
  if (fileSize < 22) {
    throw new NapCatInstallError('所选文件不是有效的 ZIP 压缩包（缺少目录尾记录）', {
      stage: 'prepare',
      code: 'INVALID_ZIP_MAGIC',
      targetDir: filePath,
    })
  }
  let fd = 0
  try {
    fd = openSync(filePath, 'r')
    const tailLen = Math.min(fileSize, EOCD_SEARCH_TAIL)
    const tailStart = fileSize - tailLen
    const tail = readBufferAt(fd, tailStart, tailLen)
    let eocdPos = -1
    for (let pos = tail.length - 22; pos >= 0; pos -= 1) {
      if (tail.readUInt32LE(pos) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(pos + 20)
        if (pos + 22 + commentLen === tail.length) {
          eocdPos = pos
          break
        }
      }
    }
    if (eocdPos < 0) {
      throw new NapCatInstallError('所选文件不是有效的 ZIP 压缩包（未找到中央目录）', {
        stage: 'prepare',
        code: 'INVALID_ZIP_MAGIC',
        targetDir: filePath,
      })
    }

    let totalEntries = tail.readUInt16LE(eocdPos + 10)
    let cdSize = tail.readUInt32LE(eocdPos + 12)
    let cdOffset = tail.readUInt32LE(eocdPos + 16)

    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locPos = eocdPos - 20
      if (locPos < 0 || tail.readUInt32LE(locPos) !== 0x07064b50) {
        throw new NapCatInstallError('所选 ZIP64 压缩包结构损坏，拒绝解压', {
          stage: 'prepare',
          code: 'INVALID_ZIP_MAGIC',
          targetDir: filePath,
        })
      }
      const z64OffsetBig = tail.readBigUInt64LE(locPos + 8)
      if (z64OffsetBig > BigInt(fileSize - 56)) {
        throw new NapCatInstallError('所选 ZIP64 压缩包目录偏移越界，拒绝解压', {
          stage: 'prepare',
          code: 'INVALID_ZIP_MAGIC',
          targetDir: filePath,
        })
      }
      const z64 = readBufferAt(fd, Number(z64OffsetBig), 56)
      if (z64.readUInt32LE(0) !== 0x06064b50) {
        throw new NapCatInstallError('所选 ZIP64 压缩包目录签名无效，拒绝解压', {
          stage: 'prepare',
          code: 'INVALID_ZIP_MAGIC',
          targetDir: filePath,
        })
      }
      const entriesBig = z64.readBigUInt64LE(32)
      const sizeBig = z64.readBigUInt64LE(40)
      const offBig = z64.readBigUInt64LE(48)
      if (entriesBig > BigInt(MAX_LOCAL_COPY_FILES)) {
        throw new NapCatInstallError(`压缩包条目数超出上限（最多 ${MAX_LOCAL_COPY_FILES} 项），拒绝解压`, {
          stage: 'extract',
          code: 'ZIP_BOMB_LIMIT',
          targetDir: filePath,
        })
      }
      totalEntries = Number(entriesBig)
      cdSize = sizeBig > BigInt(MAX_CENTRAL_DIR_BYTES + 1) ? MAX_CENTRAL_DIR_BYTES + 1 : Number(sizeBig)
      cdOffset = offBig > BigInt(fileSize) ? fileSize + 1 : Number(offBig)
    }

    if (totalEntries > MAX_LOCAL_COPY_FILES) {
      throw new NapCatInstallError(`压缩包条目数超出上限（最多 ${MAX_LOCAL_COPY_FILES} 项），拒绝解压`, {
        stage: 'extract',
        code: 'ZIP_BOMB_LIMIT',
        targetDir: filePath,
      })
    }
    if (cdSize <= 0 || cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset < 0 || cdOffset + cdSize > fileSize) {
      throw new NapCatInstallError('所选 ZIP 压缩包中央目录异常或过大，拒绝解压', {
        stage: 'prepare',
        code: cdSize > MAX_CENTRAL_DIR_BYTES ? 'ZIP_BOMB_LIMIT' : 'INVALID_ZIP_MAGIC',
        targetDir: filePath,
      })
    }

    const cd = readBufferAt(fd, cdOffset, cdSize)
    const entries: string[] = []
    let totalUncompressedBytes = 0
    let off = 0
    for (let i = 0; i < totalEntries; i += 1) {
      if (off + 46 > cd.length || cd.readUInt32LE(off) !== 0x02014b50) {
        throw new NapCatInstallError('所选 ZIP 压缩包目录记录损坏，拒绝解压', {
          stage: 'prepare',
          code: 'INVALID_ZIP_MAGIC',
          targetDir: filePath,
        })
      }
      const compressed32 = cd.readUInt32LE(off + 20)
      const uncompressed32 = cd.readUInt32LE(off + 24)
      const nameLen = cd.readUInt16LE(off + 28)
      const extraLen = cd.readUInt16LE(off + 30)
      const commentLen = cd.readUInt16LE(off + 32)
      const externalAttr = cd.readUInt32LE(off + 38)
      const recordEnd = off + 46 + nameLen + extraLen + commentLen
      if (recordEnd > cd.length) {
        throw new NapCatInstallError('所选 ZIP 压缩包条目长度越界，拒绝解压', {
          stage: 'prepare',
          code: 'INVALID_ZIP_MAGIC',
          targetDir: filePath,
        })
      }
      const name = cd.subarray(off + 46, off + 46 + nameLen).toString('utf8')
      const unixMode = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK
      if (unixMode === UNIX_SYMLINK_TYPE) {
        throw new NapCatInstallError(`压缩包包含符号链接条目，出于安全原因拒绝导入：${name}`, {
          stage: 'extract',
          code: 'UNSAFE_SYMLINK',
          targetDir: filePath,
        })
      }
      const extra = cd.subarray(off + 46 + nameLen, off + 46 + nameLen + extraLen)
      const entryBytes = uncompressed32 === 0xffffffff
        ? parseZip64UncompressedSize(extra, uncompressed32, compressed32)
        : uncompressed32
      totalUncompressedBytes += entryBytes
      if (totalUncompressedBytes > MAX_LOCAL_UNCOMPRESSED_BYTES) {
        throw new NapCatInstallError('压缩包解压后总体积超过 2 GB 安全上限，拒绝解压', {
          stage: 'extract',
          code: 'ZIP_BOMB_LIMIT',
          targetDir: filePath,
        })
      }
      entries.push(name)
      off = recordEnd
    }

    assertSafeZipEntriesStrict(entries, destRoot)
    return { entries, totalUncompressedBytes }
  } finally {
    if (fd) closeSync(fd)
  }
}

/**
 * Walk an extracted directory tree via `lstatSync` immediately after extraction, rejecting any
 * symlink (`UNSAFE_SYMLINK`), unsafe segment, or exceeded file-count / depth / byte-size cap.
 * @param rootDir - Newly extracted staging directory root.
 */
export function verifyExtractedTreeSafe(rootDir: string): void {
  let fileCount = 0
  let totalBytes = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_LOCAL_COPY_DEPTH) {
      throw new NapCatInstallError(`解压目录层级超过 ${MAX_LOCAL_COPY_DEPTH} 层，拒绝导入`, {
        stage: 'extract',
        code: 'ZIP_BOMB_LIMIT',
        targetDir: dir,
      })
    }
    assertInside(rootDir, dir)
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const name = entry.name
      if (!name || name === '.' || name === '..' || name.includes(':') || /[. ]$/u.test(name) || WINDOWS_RESERVED_DEVICE_RE.test(name)) {
        throw new NapCatInstallError(`解压结果包含非法文件名，拒绝导入：${name}`, {
          stage: 'extract',
          code: 'LOCAL_PATH_UNSAFE',
          targetDir: dir,
        })
      }
      const fullPath = join(dir, name)
      assertInside(rootDir, fullPath)
      const lst = lstatSync(fullPath)
      if (lst.isSymbolicLink()) {
        throw new NapCatInstallError(`解压结果包含符号链接，出于安全原因拒绝导入：${name}`, {
          stage: 'extract',
          code: 'UNSAFE_SYMLINK',
          targetDir: fullPath,
        })
      }
      if (lst.isDirectory()) {
        walk(fullPath, depth + 1)
      } else if (lst.isFile()) {
        fileCount += 1
        totalBytes += lst.size
        if (fileCount > MAX_LOCAL_COPY_FILES || totalBytes > MAX_LOCAL_UNCOMPRESSED_BYTES) {
          throw new NapCatInstallError('解压内容文件数或体积超过安全上限，拒绝导入', {
            stage: 'extract',
            code: 'ZIP_BOMB_LIMIT',
            targetDir: rootDir,
          })
        }
      } else {
        throw new NapCatInstallError(`解压结果包含不支持的特殊文件类型，拒绝导入：${name}`, {
          stage: 'extract',
          code: 'LOCAL_PATH_UNSAFE',
          targetDir: fullPath,
        })
      }
    }
  }
  walk(rootDir, 0)
}
