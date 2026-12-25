const BASE64_CHUNK_BYTES = 0x8000

/**
 * 将二进制音频缓冲按分块转换为 Base64 字符串，避免大数组展开触发调用栈溢出。
 * @param buffer - 原始音频字节缓冲。
 * @returns 不带 Data URI 前缀的 Base64 编码字符串。
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let index = 0; index < bytes.length; index += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(index, index + BASE64_CHUNK_BYTES))
  }
  return btoa(binary)
}
