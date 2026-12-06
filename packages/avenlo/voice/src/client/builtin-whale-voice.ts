/** 内置鲸鱼娘（大肥鱼）参考原声资源 URL，供 `<audio>` 试听与 `fetch` 读取字节。 */
export const BUILTIN_WHALE_VOICE_REF_URL = new URL('./assets/bigfish-whale-ref.mp3', import.meta.url).href

/** 内置鲸鱼娘（大肥鱼）音色复刻元数据。 */
export const BUILTIN_WHALE_VOICE_META = {
  name: '鲸鱼娘 · 大肥鱼',
  mime: 'audio/mpeg',
  omniPrefix: 'whale',
  ttsPrefix: 'whaletts',
} as const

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

const DATA_URI_BASE64_RE = /^data:[^,]*;base64,(.*)$/isu
const VALID_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted()
  }
  throw new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * 拉取内置鲸鱼娘参考原声并编码为 Base64 字符串。
 * 若打包器已将资源内联为 `data:...;base64,` URI，则直接切片校验并返回，避免在 Electron CSP 下触发 `fetch` 拦截。
 * @param signal - 可选的中止信号，用于在组件卸载或取消时中断读取。
 * @param sourceUrl - 可选参考原声 URL，默认使用内置鲸鱼娘音频资源地址。
 * @returns MP3 音频对应的 Base64 字符串。
 */
export async function loadBuiltinWhaleVoiceBase64(
  signal?: AbortSignal,
  sourceUrl: string = BUILTIN_WHALE_VOICE_REF_URL,
): Promise<string> {
  throwIfAborted(signal)
  if (/^data:/iu.test(sourceUrl)) {
    const match = DATA_URI_BASE64_RE.exec(sourceUrl)
    if (match === null) {
      throw new Error('Built-in whale voice sample must use a base64 data URI')
    }
    const base64 = match[1].replace(/\s+/gu, '')
    if (base64.length === 0) {
      throw new Error('Built-in whale voice sample is empty')
    }
    if (!VALID_BASE64_RE.test(base64)) {
      throw new Error('Built-in whale voice sample has invalid base64 payload')
    }
    return base64
  }
  const response = await fetch(sourceUrl, signal ? { signal } : undefined)
  if (!response.ok) {
    throw new Error(`Failed to load built-in whale voice sample (${String(response.status)})`)
  }
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength === 0) {
    throw new Error('Built-in whale voice sample is empty')
  }
  return arrayBufferToBase64(buffer)
}
