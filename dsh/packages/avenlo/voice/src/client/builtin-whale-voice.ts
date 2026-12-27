const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_CHUNK_BYTES = 12_288

let base64PairTable: readonly string[] | undefined

function getBase64PairTable(): readonly string[] {
  if (base64PairTable !== undefined) return base64PairTable
  const table = new Array<string>(4096)
  for (let i = 0; i < 64; i += 1) {
    const first = BASE64_ALPHABET.charAt(i)
    const base = i << 6
    for (let j = 0; j < 64; j += 1) {
      table[base | j] = first + BASE64_ALPHABET.charAt(j)
    }
  }
  base64PairTable = table
  return table
}

interface NodeBufferStatic {
  from(buffer: ArrayBuffer): { toString(encoding: 'base64'): string }
}

function isNodeBufferStatic(value: unknown): value is NodeBufferStatic {
  return typeof value === 'function' && 'from' in value && typeof value.from === 'function'
}

function encodeWithNodeBuffer(buffer: ArrayBuffer): string | undefined {
  const ctor: unknown = Reflect.get(globalThis, 'Buffer')
  if (!isNodeBufferStatic(ctor)) return undefined
  return ctor.from(buffer).toString('base64')
}

/**
 * 在无 `globalThis.Buffer` 的沙箱 Electron/Web 渲染器中，以单趟分块 12-bit 查表方式将字节数组编码为 RFC-4648 Base64 字符串。
 * @param bytes - 待编码的原始字节视图。
 * @returns 不带 Data URI 前缀的标准 Base64 编码字符串。
 */
export function encodeBytesToBase64PureJs(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  const pairs = getBase64PairTable()
  const fullLen = len - (len % 3)
  const parts: string[] = []
  const chunkTokens: string[] = []
  for (let offset = 0; offset < fullLen; offset += BASE64_CHUNK_BYTES) {
    const end = Math.min(offset + BASE64_CHUNK_BYTES, fullLen)
    let outIdx = 0
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i] ?? 0
      const b1 = bytes[i + 1] ?? 0
      const b2 = bytes[i + 2] ?? 0
      chunkTokens[outIdx++] = pairs[(b0 << 4) | (b1 >> 4)] ?? ''
      chunkTokens[outIdx++] = pairs[((b1 & 0x0f) << 8) | b2] ?? ''
    }
    chunkTokens.length = outIdx
    parts.push(chunkTokens.join(''))
  }
  const remainder = len - fullLen
  if (remainder === 1) {
    const b0 = bytes[fullLen] ?? 0
    parts.push(BASE64_ALPHABET.charAt(b0 >> 2) + BASE64_ALPHABET.charAt((b0 & 0x03) << 4) + '==')
  } else if (remainder === 2) {
    const b0 = bytes[fullLen] ?? 0
    const b1 = bytes[fullLen + 1] ?? 0
    parts.push(
      BASE64_ALPHABET.charAt(b0 >> 2)
      + BASE64_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4))
      + BASE64_ALPHABET.charAt((b1 & 0x0f) << 2)
      + '=',
    )
  }
  return parts.length === 1 ? (parts[0] ?? '') : parts.join('')
}

/**
 * 将二进制音频缓冲转换为 Base64 字符串；在 Node/Electron 环境走原生 SIMD `Buffer` 编码，
 * 纯浏览器环境走单趟分块 RFC-4648 查表编码，避免大数组展开与二次方字符串拼接。
 * @param buffer - 原始音频字节缓冲。
 * @returns 不带 Data URI 前缀的 Base64 编码字符串。
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  if (buffer.byteLength === 0) return ''
  const native = encodeWithNodeBuffer(buffer)
  if (native !== undefined) return native
  return encodeBytesToBase64PureJs(new Uint8Array(buffer))
}
