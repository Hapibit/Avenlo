/**
 * Zero-dependency ISO/IEC 18004 Byte-mode QR Code encoder (Versions 1–12, ECC Level M)
 * and crisp SVG data-URL renderer.
 *
 * @module packages/avenlo/qq/src/qr-svg.ts
 */

interface QrVersionSpec {
  readonly version: number
  readonly totalCodewords: number
  readonly ecPerBlock: number
  readonly numBlocks: number
  readonly alignCoords: readonly number[]
}

/** ISO/IEC 18004 Tables 7, 9, and Annex E for Versions 1–12 at Error Correction Level M. */
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, numBlocks: 1, alignCoords: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, numBlocks: 1, alignCoords: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, numBlocks: 1, alignCoords: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, numBlocks: 2, alignCoords: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, numBlocks: 2, alignCoords: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, numBlocks: 4, alignCoords: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, numBlocks: 4, alignCoords: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, numBlocks: 4, alignCoords: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, numBlocks: 5, alignCoords: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, numBlocks: 5, alignCoords: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 30, numBlocks: 5, alignCoords: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 22, numBlocks: 8, alignCoords: [6, 32, 58] },
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_EXP[i + 255] = x
    GF_LOG[x] = i
    x = (x << 1) ^ (x >= 128 ? 0x11d : 0)
  }
  GF_EXP[510] = 1
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i] ?? 1
    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0
      next[j] = (next[j] ?? 0) ^ coeff
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, root)
    }
    poly = next
  }
  return poly
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (rem[0] ?? 0)
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1] ?? 0, factor)
      }
    }
  }
  return rem
}

function selectVersion(byteLen: number): QrVersionSpec {
  for (const spec of VERSION_SPECS) {
    const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.numBlocks
    const countBits = spec.version <= 9 ? 8 : 16
    const maxBytes = Math.floor((dataCodewords * 8 - 4 - countBits) / 8)
    if (byteLen <= maxBytes) return spec
  }
  throw new RangeError(`QR payload too long (${byteLen} UTF-8 bytes; max supported is 287 bytes at ECC-M)`)
}

function buildDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.numBlocks
  const capBits = dataCodewords * 8
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i] ?? 0, 8)
  const terminatorLen = Math.min(4, capBits - bits.length)
  for (let i = 0; i < terminatorLen; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(dataCodewords)
  const byteCount = bits.length / 8
  for (let i = 0; i < byteCount; i += 1) {
    let val = 0
    for (let b = 0; b < 8; b += 1) val = (val << 1) | (bits[i * 8 + b] ?? 0)
    out[i] = val
  }
  const padBytes = [0xec, 0x11] as const
  for (let i = byteCount, p = 0; i < dataCodewords; i += 1, p ^= 1) {
    out[i] = padBytes[p] ?? 0xec
  }
  return out
}

function interleaveCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const numLong = spec.totalCodewords % spec.numBlocks
  const numShort = spec.numBlocks - numLong
  const shortDataLen = Math.floor(spec.totalCodewords / spec.numBlocks) - spec.ecPerBlock
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let b = 0; b < spec.numBlocks; b += 1) {
    const len = b < numShort ? shortDataLen : shortDataLen + 1
    const slice = data.subarray(offset, offset + len)
    offset += len
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock))
  }
  const out = new Uint8Array(spec.totalCodewords)
  let pos = 0
  const maxDataLen = shortDataLen + (numLong > 0 ? 1 : 0)
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) out[pos++] = block[col] ?? 0
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (const block of ecBlocks) out[pos++] = block[col] ?? 0
  }
  return out
}

function computeFormatBits(mask: number): number {
  // ECC Level M format indicator bits = 0b00.
  const data = mask & 0x7
  let rem = data << 10
  for (let bit = 14; bit >= 10; bit -= 1) {
    if (((rem >>> bit) & 1) !== 0) rem ^= 0x537 << (bit - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version: number): number {
  let rem = version << 12
  for (let bit = 17; bit >= 12; bit -= 1) {
    if (((rem >>> bit) & 1) !== 0) rem ^= 0x1f25 << (bit - 12)
  }
  return (version << 12) | rem
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function buildBaseGrid(spec: QrVersionSpec, codewords: Uint8Array): {
  readonly size: number
  readonly modules: boolean[][]
  readonly isFn: boolean[][]
} {
  const size = 4 * spec.version + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFn: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    const mRow = modules[r]
    const fRow = isFn[r]
    if (mRow && fRow) {
      mRow[c] = dark
      fRow[c] = true
    }
  }

  for (let i = 0; i < size; i += 1) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  const drawFinder = (cr: number, cc: number): void => {
    for (let dr = -4; dr <= 4; dr += 1) {
      for (let dc = -4; dc <= 4; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc))
        setFn(cr + dr, cc + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(3, 3)
  drawFinder(3, size - 4)
  drawFinder(size - 4, 3)

  const coords = spec.alignCoords
  const lastIdx = coords.length - 1
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === lastIdx) || (i === lastIdx && j === 0)) continue
      const cr = coords[i] ?? 0
      const cc = coords[j] ?? 0
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  drawFormatBits(modules, isFn, size, 0)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  let bitIdx = 0
  let upward = true
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let side = 0; side < 2; side += 1) {
        const c = right - side
        if (isFn[r]?.[c]) continue
        const dark = bitIdx < totalBits
          ? (((codewords[bitIdx >>> 3] ?? 0) >>> (7 - (bitIdx & 7))) & 1) !== 0
          : false
        bitIdx += 1
        const mRow = modules[r]
        if (mRow) mRow[c] = dark
      }
    }
    upward = !upward
  }
  return { size, modules, isFn }
}

function drawFormatBits(modules: boolean[][], isFn: boolean[][], size: number, mask: number): void {
  const bits = computeFormatBits(mask)
  const put = (r: number, c: number, dark: boolean): void => {
    const mRow = modules[r]
    const fRow = isFn[r]
    if (mRow && fRow) {
      mRow[c] = dark
      fRow[c] = true
    }
  }
  for (let i = 0; i <= 5; i += 1) put(i, 8, ((bits >>> i) & 1) !== 0)
  put(7, 8, ((bits >>> 6) & 1) !== 0)
  put(8, 8, ((bits >>> 7) & 1) !== 0)
  put(8, 7, ((bits >>> 8) & 1) !== 0)
  for (let i = 9; i <= 14; i += 1) put(8, 14 - i, ((bits >>> i) & 1) !== 0)
  for (let i = 0; i <= 7; i += 1) put(8, size - 1 - i, ((bits >>> i) & 1) !== 0)
  for (let i = 8; i <= 14; i += 1) put(size - 15 + i, 8, ((bits >>> i) & 1) !== 0)
  put(size - 8, 8, true)
}

function scorePenalty(grid: readonly (readonly boolean[])[], size: number): number {
  let penalty = 0
  const checkLine = (isRow: boolean, idx: number): void => {
    let runColor = false
    let runLen = 0
    let bits = 0
    for (let j = 0; j < size; j += 1) {
      const dark = isRow ? Boolean(grid[idx]?.[j]) : Boolean(grid[j]?.[idx])
      if (j > 0 && dark === runColor) {
        runLen += 1
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = dark
        runLen = 1
      }
      bits = ((bits << 1) | (dark ? 1 : 0)) & 0x7ff
      if (j >= 10 && (bits === 0b10111010000 || bits === 0b00001011101)) penalty += 40
    }
  }
  for (let i = 0; i < size; i += 1) {
    checkLine(true, i)
    checkLine(false, i)
  }
  let darkCount = 0
  for (let r = 0; r < size; r += 1) {
    const row = grid[r]
    const nextRow = grid[r + 1]
    for (let c = 0; c < size; c += 1) {
      const v = Boolean(row?.[c])
      if (v) darkCount += 1
      if (r + 1 < size && c + 1 < size) {
        if (v === Boolean(row?.[c + 1]) && v === Boolean(nextRow?.[c]) && v === Boolean(nextRow?.[c + 1])) {
          penalty += 3
        }
      }
    }
  }
  const total = size * size
  const balance = Math.floor(Math.abs(darkCount * 20 - total * 10) / total)
  return penalty + balance * 10
}

/**
 * Encode a UTF-8 string into an ISO/IEC 18004 Byte-mode QR Code matrix (ECC Level M, Versions 1–12).
 * @param text - UTF-8 payload string (up to 287 bytes).
 * @returns Square boolean matrix where `true` denotes a dark module.
 */
export function encodeQrMatrix(text: string): readonly (readonly boolean[])[] {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const data = buildDataCodewords(bytes, spec)
  const codewords = interleaveCodewords(data, spec)
  const { size, modules, isFn } = buildBaseGrid(spec, codewords)

  let bestScore = Number.MAX_SAFE_INTEGER
  let bestGrid: boolean[][] = modules
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFn[r]?.[c] ? val : (maskCondition(mask, r, c) ? !val : val))),
    )
    drawFormatBits(candidate, isFn, size, mask)
    const score = scorePenalty(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestGrid = candidate
    }
  }
  return bestGrid
}

/** Options controlling SVG quiet zone and module pixel scale. */
export interface QrSvgRenderOptions {
  readonly margin?: number | undefined
  readonly moduleSize?: number | undefined
}

/**
 * Render a UTF-8 string as a crisp high-contrast QR Code SVG `data:image/svg+xml;base64,...` URI.
 * Uses a `#ffffff` background and `#111111` modules so scanners read reliably in light and dark themes.
 * @param text - UTF-8 payload string to encode.
 * @param options - Optional quiet-zone module margin and module pixel size.
 * @returns Base64 SVG data URL.
 */
export function renderQrSvgDataUrl(text: string, options?: QrSvgRenderOptions): string {
  const matrix = encodeQrMatrix(text)
  const size = matrix.length
  const margin = Math.max(1, Math.min(8, Math.trunc(options?.margin ?? 4)))
  const moduleSize = Math.max(1, Math.min(24, Math.trunc(options?.moduleSize ?? 6)))
  const viewModules = size + margin * 2
  const px = viewModules * moduleSize

  const segments: string[] = []
  for (let r = 0; r < size; r += 1) {
    const row = matrix[r]
    if (!row) continue
    let c = 0
    while (c < size) {
      if (!row[c]) {
        c += 1
        continue
      }
      const start = c
      while (c < size && row[c]) c += 1
      segments.push(`M${start + margin} ${r + margin}h${c - start}v1h-${c - start}z`)
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewModules} ${viewModules}" width="${px}" height="${px}" shape-rendering="crispEdges"><rect width="${viewModules}" height="${viewModules}" fill="#ffffff"/><path d="${segments.join('')}" fill="#111111"/></svg>`
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}
