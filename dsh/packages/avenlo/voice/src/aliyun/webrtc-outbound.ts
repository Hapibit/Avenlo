/**
 * Strict-FIFO outbound DataChannel relay queue for Alibaba Cloud Model Studio WebRTC sessions.
 * Buffers frames emitted before the client's `oai-events` DataChannel opens or during transient
 * bridge write errors without losing ordering or silently overtaking failed head frames.
 * @module @deepseek-ai/dsh-avenlo-voice/src/aliyun/webrtc-outbound
 */
import { randomUUID } from 'node:crypto'
import { asError } from './client-wire-helpers.js'

const MAX_QUEUED_OUTBOUND_EVENTS = 64

/** Host-side FIFO queue relaying control frames onto the client WebRTC DataChannel bridge. */
export class WebRtcOutboundRelay {
  #sender: ((payload: Record<string, unknown>) => void) | undefined
  readonly #queue: Record<string, unknown>[] = []
  #open = false

  get isOpen(): boolean {
    return this.#open
  }

  attach(send: (payload: Record<string, unknown>) => void, isClosed: () => boolean): () => void {
    if (isClosed()) return () => {}
    this.#sender = send
    this.flush(isClosed)
    return () => {
      if (this.#sender === send) {
        this.#sender = undefined
        this.#open = false
      }
    }
  }

  markOpen(isClosed: () => boolean): void {
    if (isClosed()) return
    this.#open = true
    this.flush(isClosed)
  }

  enqueue(payload: Record<string, unknown>, isClosed: () => boolean, strict = false): void {
    if (isClosed()) return
    const frame = 'event_id' in payload ? payload : { event_id: `event_${randomUUID()}`, ...payload }
    if (this.#sender !== undefined && this.#open) {
      if (this.#queue.length > 0) this.flush(isClosed)
      if (this.#queue.length === 0) {
        if (strict) {
          this.#sender(frame)
          return
        }
        try {
          this.#sender(frame)
          return
        } catch (error) {
          console.warn(`[avenlo-voice] webrtc relay send failed: ${asError(error).message}`)
        }
      } else if (strict) {
        throw new Error('WebRTC relay send blocked by pending outbound queue')
      }
    }
    if (this.#queue.length >= MAX_QUEUED_OUTBOUND_EVENTS) {
      this.#queue.shift()
    }
    this.#queue.push(frame)
  }

  #canFlush(sender: (payload: Record<string, unknown>) => void, isClosed: () => boolean): boolean {
    return !isClosed() && this.#open && this.#sender === sender
  }

  flush(isClosed: () => boolean): void {
    if (isClosed() || !this.#open || this.#sender === undefined || this.#queue.length === 0) {
      return
    }
    const sender = this.#sender
    while (this.#queue.length > 0 && this.#canFlush(sender, isClosed)) {
      const frame = this.#queue[0]
      try {
        sender(frame)
        this.#queue.shift()
      } catch (error) {
        console.warn(`[avenlo-voice] webrtc queued relay send failed: ${asError(error).message}`)
        break
      }
    }
  }

  clear(): void {
    this.#sender = undefined
    this.#open = false
    this.#queue.length = 0
  }
}
