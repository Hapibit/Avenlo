/**
 * UTF-8 codepoint-boundary buffer clipping and bounded non-symlink text file reading
 * for `@deepseek-ai/dsh-avenlo-graph`.
 */

import { lstat, open } from 'node:fs/promises'

/** RFC 3629 §4 expected multi-byte sequence length and second-byte range validator. */
function expectedUtf8SequenceLength(lead: number): 0 | 1 | 2 | 3 | 4 {
  if (lead <= 0x7f) return 1
  if (lead >= 0xc2 && lead <= 0xdf) return 2
  if (lead >= 0xe0 && lead <= 0xef) return 3
  if (lead >= 0xf0 && lead <= 0xf4) return 4
  return 0
}

function isValidUtf8SequenceAt(buf: Buffer, start: number, len: 2 | 3 | 4): boolean {
  if (start + len > buf.byteLength) return false
  const lead = buf[start] ?? 0
  const b1 = buf[start + 1] ?? 0
  if (lead === 0xe0) {
    if (b1 < 0xa0 || b1 > 0xbf) return false
  } else if (lead === 0xed) {
    if (b1 < 0x80 || b1 > 0x9f) return false
  } else if (lead === 0xf0) {
    if (b1 < 0x90 || b1 > 0xbf) return false
  } else if (lead === 0xf4) {
    if (b1 < 0x80 || b1 > 0x8f) return false
  } else if ((b1 & 0xc0) !== 0x80) {
    return false
  }
  for (let offset = 2; offset < len; offset += 1) {
    if (((buf[start + offset] ?? 0) & 0xc0) !== 0x80) return false
  }
  return true
}

/**
 * 将 UTF-8 字节缓冲区按字节预算安全截断在完整码点边界，避免切碎多字节字符产生 `\uFFFD`。
 * @param buf - 原始 UTF-8 字节缓冲区。
 * @param maxBytes - 允许的最大字节数。
 * @returns 不超过 `maxBytes` 且末尾不包含残缺多字节序列的切片。
 */
export function clipUtf8Buffer(buf: Buffer, maxBytes: number): Buffer {
  if (Number.isNaN(maxBytes) || maxBytes <= 0 || buf.byteLength === 0) return buf.subarray(0, 0)
  let cut = maxBytes >= buf.byteLength ? buf.byteLength : Math.trunc(maxBytes)
  while (cut > 0) {
    const last = buf[cut - 1]
    if (last === undefined || (last & 0x80) === 0) break
    let leadPos = cut - 1
    let contCount = 0
    while (leadPos > 0 && contCount < 3 && ((buf[leadPos] ?? 0) & 0xc0) === 0x80) {
      leadPos -= 1
      contCount += 1
    }
    const lead = buf[leadPos] ?? 0
    if ((lead & 0xc0) === 0x80) {
      cut -= 1
      continue
    }
    if (lead <= 0x7f) {
      cut = leadPos + 1
      break
    }
    const expected = expectedUtf8SequenceLength(lead)
    if (
      (expected === 2 || expected === 3 || expected === 4)
      && leadPos + expected <= cut
      && isValidUtf8SequenceAt(buf, leadPos, expected)
    ) {
      cut = leadPos + expected
      break
    }
    cut = leadPos
  }
  return buf.subarray(0, cut)
}

/** Read up to `limit` UTF-8 bytes from a regular non-symlink file, detecting binary NUL bytes and clipping cleanly. */
export async function readBoundedTextFile(absPath: string, limit: number): Promise<
  | { readonly binary: true; readonly bytes: number }
  | { readonly binary: false; readonly bytes: number; readonly content: string; readonly truncated: boolean }
> {
  const info = await lstat(absPath)
  if (info.isSymbolicLink()) throw new Error(`路径超出当前会话工作目录（拒绝符号链接）：${absPath}`)
  if (!info.isFile()) throw new Error(`源路径不是常规文件：${absPath}`)
  const handle = await open(absPath, 'r')
  try {
    const safeLimit = Math.max(0, limit)
    const buf = Buffer.allocUnsafe(safeLimit + 1)
    let totalRead = 0
    while (totalRead < safeLimit + 1) {
      const { bytesRead } = await handle.read(buf, totalRead, safeLimit + 1 - totalRead, totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    const rawSlice = buf.subarray(0, Math.min(totalRead, safeLimit))
    if (rawSlice.includes(0)) return { binary: true as const, bytes: info.size }
    const truncated = totalRead > safeLimit
    const slice = truncated ? clipUtf8Buffer(buf.subarray(0, totalRead), safeLimit) : rawSlice
    return { binary: false as const, bytes: info.size, content: slice.toString('utf8'), truncated }
  } finally {
    await handle.close()
  }
}
