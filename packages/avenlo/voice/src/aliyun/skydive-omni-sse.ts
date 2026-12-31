/**
 * Pure SSE line framing reader with bounded inter-chunk idle timeout and clean abort/cancel handling.
 */

/** Options for {@link parseSseDataLines}. */
export interface ParseSseDataLinesOptions {
  readonly signal?: AbortSignal | undefined
  readonly idleTimeoutMs: number
  readonly createError: (message: string, code: 'ABORTED' | 'TIMEOUT') => Error
}

/**
 * Stream trimmed `data:` payloads from an HTTP SSE `ReadableStream` with a per-chunk idle timeout.
 * @param body - Response stream emitting UTF-8 SSE frames.
 * @param options - Abort signal, idle timeout in ms (0 disables), and typed error factory.
 * @returns Async generator yielding each non-empty SSE event payload.
 */
export async function* parseSseDataLines(
  body: ReadableStream<Uint8Array>,
  options: ParseSseDataLinesOptions,
): AsyncGenerator<string> {
  const { signal, idleTimeoutMs, createError } = options
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let eventData: string[] = []
  const flushEvent = (): string | undefined => {
    if (eventData.length === 0) return undefined
    const joined = eventData.join('\n').trim()
    eventData = []
    return joined.length > 0 ? joined : undefined
  }
  const onAbort = (): void => {
    void reader.cancel().catch((error: unknown) => {
      if (!signal?.aborted) {
        console.warn('[avenlo-voice] Skydive Omni SSE abort cancel failed:', error instanceof Error ? error.message : typeof error)
      }
    })
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const readChunk = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (idleTimeoutMs <= 0) return reader.read()
    let timer: ReturnType<typeof setTimeout> | undefined
    let abandoned = false
    const readPromise = reader.read()
    void readPromise.then(
      () => undefined,
      (error: unknown) => {
        if (abandoned) {
          console.warn('[avenlo-voice] Skydive Omni SSE abandoned read rejected after timeout:', error instanceof Error ? error.message : typeof error)
        }
      },
    )
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abandoned = true
        reject(createError('Aliyun Omni LLM stream timed out waiting for data', 'TIMEOUT'))
        void reader.cancel().catch((error: unknown) => {
          console.warn('[avenlo-voice] Skydive Omni SSE timeout cancel failed:', error instanceof Error ? error.message : typeof error)
        })
      }, idleTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    try {
      return await Promise.race([readPromise, timeoutPromise])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  try {
    while (true) {
      if (signal?.aborted) throw createError('Skydive Omni LLM stream aborted', 'ABORTED')
      const read = await readChunk()
      if (signal?.aborted) throw createError('Skydive Omni LLM stream aborted', 'ABORTED')
      if (read.done) break
      buffer += decoder.decode(read.value, { stream: true })
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.length === 0) {
          const payload = flushEvent()
          if (payload !== undefined) yield payload
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('data:')) {
          const value = line.slice(5)
          eventData.push(value.startsWith(' ') ? value.slice(1) : value)
        }
      }
    }
    buffer += decoder.decode()
    for (const line of buffer.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        const value = line.slice(5)
        eventData.push(value.startsWith(' ') ? value.slice(1) : value)
      }
    }
    const tail = flushEvent()
    if (tail !== undefined) yield tail
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      await reader.cancel()
    } catch (error: unknown) {
      if (!signal?.aborted) {
        console.warn('[avenlo-voice] Skydive Omni SSE reader cancel failed:', error instanceof Error ? error.message : typeof error)
      }
    }
  }
}
