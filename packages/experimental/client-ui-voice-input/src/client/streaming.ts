/** Self-contained 16 kHz mono PCM16 WebSocket streaming tap for composer voice input. */

const COMPOSER_ASR_STREAM_ROUTE = 'plugins/avenlo-voice/asr-stream'
const TARGET_SAMPLE_RATE = 16_000
const FRAME_SAMPLES = 640
const MAX_PENDING_BYTES = 128_000
const MAX_STREAM_BYTES = 1_920_000
const FINISH_TIMEOUT_MS = 8_000
const WORKLET_PROCESSOR = 'dsh-composer-streaming-pcm16'

/** Optional streaming ASR hooks accepted by {@link Recording.start}. */
export interface ComposerStreamingOptions {
  /** Enable real-time streaming ASR over WebSocket when available. */
  readonly enabled?: boolean
  /** Invoked whenever the Host streaming ASR emits a live partial transcript update. */
  readonly onPartial?: (text: string) => void
}

/** Discriminated result returned by {@link Recording.stopStreaming}. */
export type ComposerStreamingStopResult =
  | { readonly mode: 'streamed'; readonly text: string }
  | { readonly mode: 'fallback' }

function buildComposerPcm16WorkletSource(): string {
  return `class ComposerPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.inputRate = sampleRate
    this.frame = new Int16Array(${FRAME_SAMPLES})
    this.offset = 0
    this.weight = 0
    this.sum = 0
    this.previous = undefined
    this.port.onmessage = (event) => {
      if (event && event.data === 'flush') {
        if (this.offset > 0) {
          const tail = this.frame.slice(0, this.offset)
          this.port.postMessage(tail.buffer, [tail.buffer])
          this.frame = new Int16Array(${FRAME_SAMPLES})
          this.offset = 0
        }
        this.port.postMessage('flushed')
      }
    }
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel || channel.length === 0) return true
    for (let index = 0; index < channel.length; index += 1) {
      const sample = channel[index]
      const previous = this.previous ?? sample
      let remaining = ${TARGET_SAMPLE_RATE}
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < ${TARGET_SAMPLE_RATE}
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / ${TARGET_SAMPLE_RATE})
          : sample
        this.sum += value * weight
        this.weight += weight
        remaining -= weight
        if (this.weight < this.inputRate) continue
        const clamped = Math.min(1, Math.max(-1, this.sum / this.inputRate))
        this.frame[this.offset++] = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
        this.weight = 0
        this.sum = 0
        if (this.offset < this.frame.length) continue
        this.port.postMessage(this.frame.buffer, [this.frame.buffer])
        this.frame = new Int16Array(${FRAME_SAMPLES})
        this.offset = 0
      }
      this.previous = sample
    }
    return true
  }
}
registerProcessor('${WORKLET_PROCESSOR}', ComposerPcm16Processor)
`
}

class InlinePcm16Resampler {
  private frame = new Int16Array(FRAME_SAMPLES)
  private offset = 0
  private weight = 0
  private sum = 0
  private previous: number | undefined

  constructor(private readonly inputRate: number, private readonly emit: (frame: ArrayBuffer) => void) {}

  push(samples: Float32Array): void {
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index] ?? 0
      const previous = this.previous ?? sample
      let remaining = TARGET_SAMPLE_RATE
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < TARGET_SAMPLE_RATE
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / TARGET_SAMPLE_RATE)
          : sample
        this.sum += value * weight
        this.weight += weight
        remaining -= weight
        if (this.weight < this.inputRate) continue
        const clamped = Math.min(1, Math.max(-1, this.sum / this.inputRate))
        this.frame[this.offset++] = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
        this.weight = 0
        this.sum = 0
        if (this.offset < this.frame.length) continue
        this.emit(this.frame.buffer)
        this.frame = new Int16Array(FRAME_SAMPLES)
        this.offset = 0
      }
      this.previous = sample
    }
  }

  flushPartial(): void {
    if (this.offset <= 0) return
    this.emit(this.frame.buffer.slice(0, this.offset * 2))
    this.frame = new Int16Array(FRAME_SAMPLES)
    this.offset = 0
  }
}

/** Resolve `ws(s)://.../plugins/avenlo-voice/asr-stream` from `__DSH_TRANSPORT__.streamBaseUrl ?? document.baseURI`. */
export function resolveComposerAsrStreamUrl(): string | undefined {
  const transport: unknown = Reflect.get(globalThis, '__DSH_TRANSPORT__')
  const streamBaseUrl = typeof transport === 'object' && transport !== null && !Array.isArray(transport)
    && typeof Reflect.get(transport, 'streamBaseUrl') === 'string'
    ? String(Reflect.get(transport, 'streamBaseUrl'))
    : undefined
  const base = streamBaseUrl
    ?? (typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : undefined)
    ?? (typeof globalThis.location === 'object' && typeof globalThis.location.href === 'string'
      ? globalThis.location.href
      : undefined)
  if (!base) return undefined
  try {
    const url = new URL(COMPOSER_ASR_STREAM_ROUTE, base)
    if (url.protocol === 'https:') url.protocol = 'wss:'
    else if (url.protocol === 'http:') url.protocol = 'ws:'
    return url.protocol === 'wss:' || url.protocol === 'ws:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

function canTapPcm16(context: AudioContext): { readonly worklet: boolean; readonly script: boolean } {
  const rawWorklet: unknown = Reflect.get(context, 'audioWorklet')
  const worklet = typeof rawWorklet === 'object'
    && rawWorklet !== null
    && typeof Reflect.get(rawWorklet, 'addModule') === 'function'
    && typeof AudioWorkletNode === 'function'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
  const script = typeof Reflect.get(context, 'createScriptProcessor') === 'function'
  return { worklet, script }
}

type StreamingChannelPhase = 'connecting' | 'streaming' | 'finishing' | 'closed'

/** Non-blocking streaming PCM16 tap attached to an active `Recording`'s `AudioContext`. */
export class ComposerStreamingChannel {
  private ws: WebSocket | undefined
  private phase: StreamingChannelPhase = 'connecting'
  private totalBytes = 0
  private pendingBytes = 0
  private latestPartial = ''
  private readonly pendingFrames: ArrayBuffer[] = []
  private captureNode: AudioNode | undefined
  private sinkNode: GainNode | undefined
  private workletPort: MessagePort | undefined
  private resampler: InlinePcm16Resampler | undefined
  private detachCapture: (() => void) | undefined
  private detachSocket: (() => void) | undefined
  private flushWaiter: (() => void) | undefined
  private finishTimer: ReturnType<typeof setTimeout> | undefined
  private resolveDone: ((result: ComposerStreamingStopResult) => void) | undefined

  private constructor(
    private readonly context: AudioContext,
    private readonly sourceNode: MediaStreamAudioSourceNode,
    private readonly onPartial: ((text: string) => void) | undefined,
    url: string,
    capabilities: { readonly worklet: boolean; readonly script: boolean },
  ) {
    this.openSocket(url)
    if (this.phase === 'connecting') void this.mountPcmTap(capabilities)
  }

  /** Create and attach a non-blocking streaming channel when WS and PCM tap capabilities exist. */
  static tryCreate(
    context: AudioContext,
    sourceNode: MediaStreamAudioSourceNode,
    options: ComposerStreamingOptions | undefined,
  ): ComposerStreamingChannel | undefined {
    if (options?.enabled !== true || typeof WebSocket !== 'function') return undefined
    const capabilities = canTapPcm16(context)
    if (!capabilities.worklet && !capabilities.script) return undefined
    const url = resolveComposerAsrStreamUrl()
    if (url === undefined) return undefined
    return new ComposerStreamingChannel(context, sourceNode, options.onPartial, url, capabilities)
  }

  /** True once the Host streaming ASR WebSocket completed handshake and is actively accepting PCM16 frames. */
  isReady(): boolean {
    return this.phase === 'streaming' && this.ws?.readyState === WebSocket.OPEN
  }

  /** Flush trailing PCM16 samples, send `{ type: 'finish' }`, release hardware, and resolve the final transcript. */
  async finish(stopHardware: () => void): Promise<ComposerStreamingStopResult> {
    if (!this.isReady()) {
      this.close()
      return { mode: 'fallback' }
    }
    this.phase = 'finishing'
    this.resampler?.flushPartial()
    if (this.workletPort !== undefined) {
      const port = this.workletPort
      this.workletPort = undefined
      await new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (this.flushWaiter === done) this.flushWaiter = undefined
          resolve()
        }
        const timer = setTimeout(done, 50)
        this.flushWaiter = done
        try {
          port.postMessage('flush')
        } catch {
          done()
        }
      })
    }
    this.teardownTap()
    stopHardware()

    const ws = this.ws
    if (this.readPhase() !== 'finishing' || ws === undefined || ws.readyState !== WebSocket.OPEN) {
      this.close()
      return { mode: 'fallback' }
    }
    return await new Promise<ComposerStreamingStopResult>((resolve) => {
      this.resolveDone = resolve
      this.finishTimer = setTimeout(() => {
        this.finishTimer = undefined
        this.settleDone({ mode: 'fallback' })
      }, FINISH_TIMEOUT_MS)
      try {
        ws.send(JSON.stringify({ type: 'finish' }))
      } catch {
        this.settleDone({ mode: 'fallback' })
      }
    })
  }

  /** Tear down audio tap, close WebSocket, and abort any pending finish cleanly. */
  close(): void {
    if (this.phase === 'closed') return
    this.settleDone({ mode: 'fallback' })
  }

  private readPhase(): StreamingChannelPhase {
    return this.phase
  }

  private settleDone(result: ComposerStreamingStopResult): void {
    if (this.phase === 'closed') return
    this.phase = 'closed'
    if (this.finishTimer !== undefined) {
      clearTimeout(this.finishTimer)
      this.finishTimer = undefined
    }
    const waiter = this.flushWaiter
    this.flushWaiter = undefined
    waiter?.()
    this.pendingFrames.length = 0
    this.pendingBytes = 0
    this.teardownTap()
    const resolve = this.resolveDone
    this.resolveDone = undefined
    this.closeSocket()
    resolve?.(result)
  }

  private degradeToFallback(): void {
    this.settleDone({ mode: 'fallback' })
  }

  private openSocket(url: string): void {
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch {
      this.phase = 'closed'
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    const onMessage = (event: MessageEvent): void => {
      if (this.phase === 'closed' || typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      const type: unknown = Reflect.get(parsed, 'type')
      if (type === 'ready') {
        if (this.phase !== 'connecting') return
        this.phase = 'streaming'
        const buffered = this.pendingFrames.splice(0)
        this.pendingBytes = 0
        for (const frame of buffered) {
          if (ws.readyState !== WebSocket.OPEN) break
          try { ws.send(frame) } catch { this.degradeToFallback(); return }
        }
        return
      }
      if (type === 'partial') {
        const text: unknown = Reflect.get(parsed, 'text')
        if (typeof text === 'string' && (this.phase === 'connecting' || this.phase === 'streaming')) {
          this.latestPartial = text
          this.onPartial?.(text)
        }
        return
      }
      if (type === 'done') {
        if (this.phase !== 'finishing') {
          this.teardownTap()
          this.settleDone({ mode: 'fallback' })
          return
        }
        const text: unknown = Reflect.get(parsed, 'text')
        const finalText = typeof text === 'string' ? text : this.latestPartial
        this.latestPartial = finalText
        this.settleDone({ mode: 'streamed', text: finalText.trim() })
        return
      }
      if (type === 'error') {
        this.degradeToFallback()
      }
    }

    const onError = (): void => { this.degradeToFallback() }
    const onClose = (): void => { this.degradeToFallback() }

    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    this.detachSocket = () => {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
  }

  private pushFrame(frame: ArrayBuffer): void {
    if (this.phase === 'closed' || frame.byteLength < 2) return
    if (this.totalBytes + frame.byteLength > MAX_STREAM_BYTES) return
    this.totalBytes += frame.byteLength
    if ((this.phase === 'streaming' || this.phase === 'finishing') && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(frame)
      } catch {
        this.degradeToFallback()
      }
      return
    }
    if (this.phase === 'connecting' && this.pendingBytes + frame.byteLength <= MAX_PENDING_BYTES) {
      this.pendingFrames.push(frame)
      this.pendingBytes += frame.byteLength
    }
  }

  private async mountPcmTap(capabilities: { readonly worklet: boolean; readonly script: boolean }): Promise<void> {
    let mounted = false
    if (capabilities.worklet) {
      const workletUrl = URL.createObjectURL(new Blob([buildComposerPcm16WorkletSource()], { type: 'text/javascript' }))
      try {
        await this.context.audioWorklet.addModule(workletUrl)
        if (this.phase !== 'connecting' && this.phase !== 'streaming') return
        const node = new AudioWorkletNode(this.context, WORKLET_PROCESSOR, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
        })
        node.port.onmessage = (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) this.pushFrame(event.data)
          else if (event.data === 'flushed') this.flushWaiter?.()
        }
        this.workletPort = node.port
        this.captureNode = node
        this.detachCapture = () => {
          node.port.onmessage = null
          try { node.port.close() } catch { /* port already closed */ }
        }
        mounted = true
      } catch {
        mounted = false
      } finally {
        URL.revokeObjectURL(workletUrl)
      }
    }
    if (!mounted && capabilities.script && (this.phase === 'connecting' || this.phase === 'streaming')) {
      try {
        /* oxlint-disable typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
        const scriptNode = this.context.createScriptProcessor(4096, 1, 1)
        const rate = typeof this.context.sampleRate === 'number' && this.context.sampleRate > 0
          ? this.context.sampleRate
          : TARGET_SAMPLE_RATE
        const resampler = new InlinePcm16Resampler(rate, (buf) => { this.pushFrame(buf) })
        this.resampler = resampler
        scriptNode.onaudioprocess = (event) => {
          resampler.push(event.inputBuffer.getChannelData(0))
        }
        this.captureNode = scriptNode
        this.detachCapture = () => { scriptNode.onaudioprocess = null }
        mounted = true
        /* oxlint-enable typescript/no-deprecated */
      } catch {
        mounted = false
      }
    }
    if (this.phase !== 'connecting' && this.phase !== 'streaming') {
      this.teardownTap()
      return
    }
    if (!mounted || this.captureNode === undefined) {
      this.degradeToFallback()
      return
    }
    try {
      this.sourceNode.connect(this.captureNode)
      const dest = (this.context as Partial<AudioContext>).destination
      if (typeof this.context.createGain === 'function' && dest !== undefined) {
        const sink = this.context.createGain()
        sink.gain.value = 0
        this.captureNode.connect(sink)
        sink.connect(dest)
        this.sinkNode = sink
      }
    } catch {
      this.degradeToFallback()
    }
  }

  private teardownTap(): void {
    this.detachCapture?.()
    this.detachCapture = undefined
    this.workletPort = undefined
    this.resampler = undefined
    try { this.captureNode?.disconnect() } catch { /* node already disconnected */ }
    try { this.sinkNode?.disconnect() } catch { /* node already disconnected */ }
    this.captureNode = undefined
    this.sinkNode = undefined
  }

  private closeSocket(): void {
    this.detachSocket?.()
    this.detachSocket = undefined
    const ws = this.ws
    this.ws = undefined
    if (ws !== undefined && ws.readyState !== WebSocket.CLOSED) {
      try { ws.close(1000) } catch { /* socket already closed */ }
    }
  }
}
