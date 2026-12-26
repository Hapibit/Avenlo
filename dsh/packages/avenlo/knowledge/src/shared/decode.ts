/**
 * Text decoding adapted from CodfishYao/dsh-knowledge-base-local 1.2.6, src/extract.js.
 * Copyright (c) 2026 CodfishYao (yaohaolin.cn). MIT.
 */

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

const DECODE_CHUNK_BYTES = 256 * 1024

const BINARY_SIGNATURES = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // PDF
  [0x50, 0x4b, 0x03, 0x04], // ZIP and OOXML
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xd0, 0xcf, 0x11, 0xe0], // OLE
  [0x7f, 0x45, 0x4c, 0x46], // ELF
] as const

function hasDisallowedControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/** Decode source text without accepting invalid sequences or disguised binary data.
 * @param bytes - Original text bytes, encoded as UTF-8 or GB18030.
 * @returns Decoded text.
 */
export function decodeSourceText(bytes: Uint8Array): string {
  if (BINARY_SIGNATURES.some(signature => signature.every((byte, index) => bytes[index] === byte))) {
    throw new Error('检测到二进制文件，无法作为普通文本读取。')
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (_error) {
    // A BOM identifies UTF-8 even when a later sequence is malformed.
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new Error('UTF-8 文本包含无效字节。')
    }
    try {
      text = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
    } catch (_decodeError) {
      throw new Error('文件无法按 UTF-8 或 GB18030 解码。')
    }
  }

  if (hasDisallowedControlChar(text)) {
    throw new Error('文本包含二进制控制字符。')
  }
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

async function decodeStreamParts(
  encoding: 'utf-8' | 'gb18030',
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted()
  if (bytes.byteLength <= DECODE_CHUNK_BYTES) {
    return [new TextDecoder(encoding, { fatal: true }).decode(bytes)]
  }
  const decoder = new TextDecoder(encoding, { fatal: true })
  const parts: string[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += DECODE_CHUNK_BYTES) {
    signal?.throwIfAborted()
    const end = Math.min(bytes.byteLength, offset + DECODE_CHUNK_BYTES)
    const chunk = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength })
    if (chunk.length > 0) parts.push(chunk)
    if (end < bytes.byteLength) await yieldToEventLoop()
  }
  const tail = decoder.decode()
  if (tail.length > 0) parts.push(tail)
  return parts.length === 0 ? [''] : parts
}

/** Decode source text across cooperative event-loop slices without blocking on multi-megabyte inputs.
 * @param bytes - Original text bytes, encoded as UTF-8 or GB18030.
 * @param signal - Optional cancellation signal checked between slices.
 * @returns Decoded text.
 */
export async function decodeSourceTextAsync(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  if (BINARY_SIGNATURES.some(signature => signature.every((byte, index) => bytes[index] === byte))) {
    throw new Error('检测到二进制文件，无法作为普通文本读取。')
  }

  let parts: string[]
  try {
    parts = await decodeStreamParts('utf-8', bytes, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    // A BOM identifies UTF-8 even when a later sequence is malformed.
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new Error('UTF-8 文本包含无效字节。')
    }
    try {
      parts = await decodeStreamParts('gb18030', bytes, signal)
    } catch (decodeError) {
      if (signal?.aborted) throw decodeError
      throw new Error('文件无法按 UTF-8 或 GB18030 解码。')
    }
  }

  for (let index = 0; index < parts.length; index += 1) {
    signal?.throwIfAborted()
    if (hasDisallowedControlChar(parts[index] ?? '')) {
      throw new Error('文本包含二进制控制字符。')
    }
    if (parts.length > 1 && index + 1 < parts.length) {
      await yieldToEventLoop()
    }
  }
  signal?.throwIfAborted()
  const full = parts.length === 1 ? (parts[0] ?? '') : parts.join('')
  return full.startsWith('\uFEFF') ? full.slice(1) : full
}
