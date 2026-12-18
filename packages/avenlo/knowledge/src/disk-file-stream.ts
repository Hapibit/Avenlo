/**
 * Cancellation-safe, FD-leak-free `ReadableStream<Uint8Array>` wrapper around `fs.createReadStream`
 * for knowledge uploads and linked-folder sync.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/disk-file-stream
 */

import { createReadStream, type ReadStream } from 'node:fs'

/**
 * Open a local file as a Web `ReadableStream<Uint8Array>` bound to `signal`.
 * Guarantees clean `ReadStream.destroy()`, listener removal, and zero `ERR_INVALID_STATE`
 * exceptions when the consumer cancels early (e.g. upload size cap exceeded) or aborts.
 */
export function createDiskFileStream(absPath: string, signal: AbortSignal): ReadableStream<Uint8Array> {
  let stream: ReadStream | undefined
  let closed = false
  let onAbort: (() => void) | undefined

  const cleanup = (): void => {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
      onAbort = undefined
    }
    if (stream !== undefined) {
      stream.removeAllListeners()
      if (!stream.destroyed) stream.destroy()
      stream = undefined
    }
  }

  const safeSettle = (fn: () => void): void => {
    try {
      fn()
    } catch (error: unknown) {
      if (!(error instanceof TypeError)) throw error
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) {
        closed = true
        controller.error(signal.reason ?? new Error('aborted'))
        return
      }
      const reader = createReadStream(absPath)
      stream = reader
      onAbort = (): void => {
        if (closed) return
        closed = true
        cleanup()
        safeSettle(() => { controller.error(signal.reason ?? new Error('aborted')) })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      reader.on('data', (chunk) => {
        if (closed) return
        try {
          controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk))
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            reader.pause()
          }
        } catch {
          closed = true
          cleanup()
        }
      })
      reader.once('end', () => {
        if (closed) return
        closed = true
        cleanup()
        safeSettle(() => { controller.close() })
      })
      reader.once('error', (error) => {
        if (closed) return
        closed = true
        cleanup()
        safeSettle(() => { controller.error(error) })
      })
    },
    pull() {
      if (!closed && stream !== undefined) {
        stream.resume()
      }
    },
    cancel() {
      closed = true
      cleanup()
    },
  })
}
