/**
 * Pure-Node PNG sprite-tile cropping and injectable image cropper seam for Bilibili `videoshot` sheets.
 * Zero external runtime dependencies: supports 8-bit non-interlaced Gray/RGB/Gray+A/RGBA PNGs via `node:zlib`
 * and delegates JPEG/WebP sheets to an optional injected `cropImageTile` hook when present.
 *
 * @module packages/avenlo/qq/src/bili-sprite-crop.ts
 */

import { deflateSync, inflateSync } from 'node:zlib'
import { sniffImageMime } from './qq-shared-utils.ts'
import type { LoggerLike } from './types.ts'

/** Pixel crop rectangle on a Bilibili `videoshot` sprite sheet. */
export interface SpriteTileRect {
  readonly tileX: number
  readonly tileY: number
  readonly width: number
  readonly height: number
}

/** Optional host/test image cropper callback (e.g. backed by `sharp` when available). */
export type CropImageTileFn = (
  sheetBuffer: Buffer,
  tile: SpriteTileRect,
) => Promise<Buffer | null>

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_PNG_DIM = 8_192
const MAX_INFLATED_BYTES = 32 * 1024 * 1024

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(typeAscii: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(typeAscii, 'ascii')
  const crcInput = Buffer.concat([typeBuf, data])
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBuf.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(crcInput), 8 + data.length)
  return out
}

function channelsForPngColorType(colorType: number): number {
  switch (colorType) {
    case 0: return 1
    case 2: return 3
    case 4: return 2
    case 6: return 4
    default: return 0
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function unfilterPngRows(raw: Buffer, width: number, height: number, bpp: number): Buffer | null {
  const stride = width * bpp
  if (raw.length < height * (stride + 1)) return null
  const out = Buffer.allocUnsafe(height * stride)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? -1
    const srcOff = y * (stride + 1) + 1
    const dstOff = y * stride
    const prevOff = (y - 1) * stride
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[srcOff + x] ?? 0
      const a = x >= bpp ? (out[dstOff + x - bpp] ?? 0) : 0
      const b = y > 0 ? (out[prevOff + x] ?? 0) : 0
      const c = y > 0 && x >= bpp ? (out[prevOff + x - bpp] ?? 0) : 0
      let val: number
      switch (filter) {
        case 0: val = byte; break
        case 1: val = (byte + a) & 0xff; break
        case 2: val = (byte + b) & 0xff; break
        case 3: val = (byte + ((a + b) >>> 1)) & 0xff; break
        case 4: val = (byte + paethPredictor(a, b, c)) & 0xff; break
        default: return null
      }
      out[dstOff + x] = val
    }
  }
  return out
}

function isValidTileRect(tile: SpriteTileRect): boolean {
  return Number.isInteger(tile.tileX)
    && Number.isInteger(tile.tileY)
    && Number.isInteger(tile.width)
    && Number.isInteger(tile.height)
    && tile.tileX >= 0
    && tile.tileY >= 0
    && tile.width > 0
    && tile.height > 0
}

/**
 * Losslessly crop a pixel rectangle from an 8-bit non-interlaced PNG buffer using `node:zlib`.
 * Returns `null` for unsupported PNG encodings, corrupt bytes, or out-of-bounds crop rectangles.
 * @param buffer - Source PNG buffer.
 * @param tile - Positive integer crop rectangle.
 * @returns Valid cropped PNG buffer or `null`.
 */
export function cropPngTile(buffer: Buffer, tile: SpriteTileRect): Buffer | null {
  if (!isValidTileRect(tile)) return null
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIG)) return null

  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let compression = -1
  let filterMethod = -1
  let interlace = -1
  const idatParts: Buffer[] = []

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buffer.length) return null
    const data = buffer.subarray(dataStart, dataEnd)
    offset = dataEnd + 4

    if (type === 'IHDR') {
      if (length !== 13) return null
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8] ?? 0
      colorType = data[9] ?? -1
      compression = data[10] ?? -1
      filterMethod = data[11] ?? -1
      interlace = data[12] ?? -1
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }

  const bpp = channelsForPngColorType(colorType)
  if (
    width <= 0 || height <= 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM
    || bitDepth !== 8 || bpp === 0 || compression !== 0 || filterMethod !== 0 || interlace !== 0
    || idatParts.length === 0
  ) {
    return null
  }
  if (tile.tileX + tile.width > width || tile.tileY + tile.height > height) {
    return null
  }

  let inflated: Buffer
  try {
    inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: MAX_INFLATED_BYTES })
  } catch {
    return null
  }

  const pixels = unfilterPngRows(inflated, width, height, bpp)
  if (!pixels) return null

  const srcStride = width * bpp
  const dstStride = tile.width * bpp
  const filteredOut = Buffer.allocUnsafe(tile.height * (dstStride + 1))
  for (let row = 0; row < tile.height; row += 1) {
    const outRowStart = row * (dstStride + 1)
    filteredOut[outRowStart] = 0
    const srcStart = (tile.tileY + row) * srcStride + tile.tileX * bpp
    pixels.copy(filteredOut, outRowStart + 1, srcStart, srcStart + dstStride)
  }

  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(tile.width, 0)
  ihdr.writeUInt32BE(tile.height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(filteredOut)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Attempt to crop one Bilibili `videoshot` tile from `sheetBuffer`.
 * Uses an injected `cropImageTile` hook first (when provided), then pure-Node PNG cropping.
 * Returns `null` cleanly whenever cropping is unavailable, fails, or exceeds image bounds.
 * @param sheetBuffer - Fetched sprite sheet bytes.
 * @param tile - Tile crop rectangle.
 * @param cropImageTile - Optional injected cropper (e.g. `sharp`).
 * @returns Cropped image bytes (valid image MIME) or `null`.
 */
export async function cropBiliSpriteTile(
  sheetBuffer: Buffer,
  tile: SpriteTileRect,
  cropImageTile?: CropImageTileFn,
  log?: LoggerLike,
): Promise<Buffer | null> {
  if (!isValidTileRect(tile) || sheetBuffer.length === 0) return null
  if (cropImageTile) {
    try {
      const cropped = await cropImageTile(sheetBuffer, tile)
      if (cropped && cropped.length > 0 && sniffImageMime(cropped) !== null) return cropped
    } catch (err) {
      log?.warn?.(`[avenlo-qq] Bilibili sprite tile crop hook skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return sniffImageMime(sheetBuffer) === 'image/png' ? cropPngTile(sheetBuffer, tile) : null
}
