/**
 * In-memory RGB(A) PNG decoding for bounded window probes and R2 confirmation previews.
 * @module @deepseek-ai/dsh-avenlo-observation/src/r2-highlight-png
 */
import { promisify } from 'node:util'
import { deflate, deflateSync, inflate, inflateSync } from 'node:zlib'
import { assemblePngBytes, clampInt, PNG_SIGNATURE } from './internal-utils.ts'

const inflateAsync = promisify(inflate)
const deflateAsync = promisify(deflate)

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

interface PngHeader {
  readonly width: number
  readonly height: number
  readonly colorType: number
  readonly bpp: number
  readonly compressed: Buffer
}

interface ParsedHighlightPngHeader extends PngHeader {
  readonly rx0: number
  readonly ry0: number
  readonly rx1: number
  readonly ry1: number
  readonly cropLeft: number
  readonly cropTop: number
  readonly cropW: number
  readonly cropH: number
}

function parsePngHeader(pngBytes: Uint8Array): PngHeader | undefined {
  if (pngBytes.byteLength < 32 || !PNG_SIGNATURE.every((b, i) => pngBytes[i] === b)) return undefined
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts: Uint8Array[] = []
  while (offset + 12 <= pngBytes.byteLength) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(
      pngBytes[offset + 4] ?? 0, pngBytes[offset + 5] ?? 0, pngBytes[offset + 6] ?? 0, pngBytes[offset + 7] ?? 0,
    )
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > pngBytes.byteLength) break
    const chunkData = pngBytes.subarray(dataStart, dataEnd)
    if (type === 'IHDR' && chunkData.length >= 13) {
      const ihdrView = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength)
      width = ihdrView.getUint32(0, false)
      height = ihdrView.getUint32(4, false)
      bitDepth = chunkData[8] ?? 0
      colorType = chunkData[9] ?? 0
    } else if (type === 'IDAT') {
      idatParts.push(chunkData)
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (
    width < 1 || height < 1 || width > 8192 || height > 8192
    || bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || idatParts.length === 0
  ) {
    return undefined
  }
  return { width, height, colorType, bpp: colorType === 6 ? 4 : 3, compressed: Buffer.concat(idatParts) }
}

function parseHighlightPngHeader(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): ParsedHighlightPngHeader | undefined {
  const header = parsePngHeader(pngBytes)
  if (!header) return undefined
  const { width, height } = header
  const rx0 = clampInt(Math.round(rect.x), 0, width - 1)
  const ry0 = clampInt(Math.round(rect.y), 0, height - 1)
  const rx1 = clampInt(Math.round(rect.x + Math.max(4, rect.w)), rx0 + 1, width - 1)
  const ry1 = clampInt(Math.round(rect.y + Math.max(4, rect.h)), ry0 + 1, height - 1)
  const cropW = Math.min(width, Math.max(rx1 - rx0 + 80, Math.min(640, width)))
  const cropH = Math.min(height, Math.max(ry1 - ry0 + 80, Math.min(420, height)))
  return {
    ...header,
    rx0,
    ry0,
    rx1,
    ry1,
    cropLeft: clampInt(Math.floor((rx0 + rx1) / 2) - Math.floor(cropW / 2), 0, width - cropW),
    cropTop: clampInt(Math.floor((ry0 + ry1) / 2) - Math.floor(cropH / 2), 0, height - cropH),
    cropW,
    cropH,
  }
}

function unfilterPngRows(raw: Buffer, { width, height, bpp }: PngHeader, maxRow: number): Uint8Array | undefined {
  const stride = width * bpp
  if (raw.byteLength < height * (stride + 1)) {
    return undefined
  }
  const pixels = new Uint8Array(maxRow * stride)
  for (let y = 0; y < maxRow; y += 1) {
    const filterType = raw[y * (stride + 1)] ?? 0
    if (filterType > 4) return undefined
    const srcOffset = y * (stride + 1) + 1
    const dstOffset = y * stride
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[srcOffset + x] ?? 0
      const a = x >= bpp ? (pixels[dstOffset + x - bpp] ?? 0) : 0
      const b = y > 0 ? (pixels[dstOffset - stride + x] ?? 0) : 0
      const c = y > 0 && x >= bpp ? (pixels[dstOffset - stride + x - bpp] ?? 0) : 0
      let decoded = rawByte
      if (filterType === 1) decoded = (rawByte + a) & 0xff
      else if (filterType === 2) decoded = (rawByte + b) & 0xff
      else if (filterType === 3) decoded = (rawByte + ((a + b) >> 1)) & 0xff
      else if (filterType === 4) decoded = (rawByte + paethPredictor(a, b, c)) & 0xff
      pixels[dstOffset + x] = decoded
    }
  }

  return pixels
}

/** Probe images stay small even if a worker ignores its requested scale. */
export const WINDOW_PROBE_MAX_DIMENSION = 96

/** Return a new 64×36 luma plane, never the color image or any reference to its storage. */
export function windowProbeLuma(bytes: Uint8Array, width: number, height: number): Uint8Array | undefined {
  if (bytes.length > 48 * 1024 || width > WINDOW_PROBE_MAX_DIMENSION || height > WINDOW_PROBE_MAX_DIMENSION) return
  const header = parsePngHeader(bytes)
  if (!header || header.width !== width || header.height !== height || bytes[28] !== 0) return
  const { bpp, compressed } = header
  const size = (width * bpp + 1) * height
  let raw: Buffer
  try {
    raw = inflateSync(compressed, { maxOutputLength: size })
  } catch {
    // Corrupt or oversized data is not evidence of a screen change.
    return
  }
  if (raw.length !== size) return
  const pixels = unfilterPngRows(raw, header, height)
  if (!pixels) return
  const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  const luma = new Uint8Array(64 * 36)
  for (let y = 0; y < 36; y++) {
    const row = Math.floor((y + .5) * height / 36) * width
    for (let x = 0; x < 64; x++) {
      const i = (row + Math.floor((x + .5) * width / 64)) * bpp
      const gray = (77 * view.getUint8(i) + 150 * view.getUint8(i + 1) + 29 * view.getUint8(i + 2)) >> 8
      luma[y * 64 + x] = bpp === 4 ? Math.round(gray * view.getUint8(i + 3) / 255) : gray
    }
  }
  return luma
}

function buildHighlightedCropRaw(
  raw: Buffer,
  header: ParsedHighlightPngHeader,
): { readonly outRaw: Buffer; readonly ihdr: Buffer } | undefined {
  const { width, height, colorType, bpp, rx0, ry0, rx1, ry1, cropLeft, cropTop, cropW, cropH } = header
  const stride = width * bpp
  const maxRow = Math.min(height, cropTop + cropH)
  const pixels = unfilterPngRows(raw, header, maxRow)
  if (!pixels) return undefined
  const paintPixel = (px: number, py: number, r: number, g: number, b: number): void => {
    if (px < 0 || px >= width || py < 0 || py >= maxRow) return
    const idx = (py * width + px) * bpp
    pixels[idx] = r
    pixels[idx + 1] = g
    pixels[idx + 2] = b
    if (bpp === 4) pixels[idx + 3] = 255
  }
  const thickness = 3
  for (let t = 0; t < thickness; t += 1) {
    for (let x = rx0; x <= rx1; x += 1) {
      paintPixel(x, ry0 + t, 239, 68, 68)
      paintPixel(x, ry1 - t, 239, 68, 68)
    }
    for (let y = ry0; y <= ry1; y += 1) {
      paintPixel(rx0 + t, y, 239, 68, 68)
      paintPixel(rx1 - t, y, 239, 68, 68)
    }
  }
  const badgeW = Math.min(26, width - rx0)
  const badgeH = Math.min(12, Math.max(4, ry0))
  const badgeTop = Math.max(0, ry0 - badgeH)
  for (let by = badgeTop; by < badgeTop + badgeH; by += 1) {
    for (let bx = rx0; bx < rx0 + badgeW; bx += 1) {
      paintPixel(bx, by, 220, 38, 38)
    }
  }

  const cropStride = cropW * bpp
  const outRaw = Buffer.alloc(cropH * (cropStride + 1))
  for (let y = 0; y < cropH; y += 1) {
    const rowDst = y * (cropStride + 1)
    outRaw[rowDst] = 0
    const srcRow = (cropTop + y) * stride + cropLeft * bpp
    outRaw.set(pixels.subarray(srcRow, srcRow + cropStride), rowDst + 1)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(cropW, 0)
  ihdr.writeUInt32BE(cropH, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return { outRaw, ihdr }
}

/**
 * Draw a red highlight box and crop around `rect` inside an RGB/RGBA PNG image buffer.
 * @param pngBytes - Source PNG bytes to annotate.
 * @param rect - Target highlight rectangle in pixel coordinates.
 * @returns Highlighted PNG bytes, or the original bytes when annotation fails or input is unsupported.
 */
export function annotatePngWithHighlightBox(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): Uint8Array {
  try {
    const header = parseHighlightPngHeader(pngBytes, rect)
    if (header === undefined) return pngBytes
    const built = buildHighlightedCropRaw(inflateSync(header.compressed), header)
    if (built === undefined) return pngBytes
    return assemblePngBytes(built.ihdr, deflateSync(built.outRaw))
  } catch {
    return pngBytes
  }
}

/**
 * Asynchronous variant of {@link annotatePngWithHighlightBox} offloading zlib inflate/deflate to libuv
 * so large R2 preview screenshots never stall the Host event loop.
 * @param pngBytes - Source PNG bytes to annotate.
 * @param rect - Target highlight rectangle in pixel coordinates.
 * @returns Highlighted PNG bytes, or the original bytes when annotation fails or input is unsupported.
 */
export async function annotatePngWithHighlightBoxAsync(
  pngBytes: Uint8Array,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): Promise<Uint8Array> {
  try {
    const header = parseHighlightPngHeader(pngBytes, rect)
    if (header === undefined) return pngBytes
    const built = buildHighlightedCropRaw(await inflateAsync(header.compressed), header)
    if (built === undefined) return pngBytes
    return assemblePngBytes(built.ihdr, await deflateAsync(built.outRaw))
  } catch {
    return pngBytes
  }
}
