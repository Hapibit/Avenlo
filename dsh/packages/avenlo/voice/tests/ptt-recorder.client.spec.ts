import { afterEach, describe, expect, it, vi } from 'vitest'
import { startSingleUtteranceRecorder } from '../src/client/ptt-recorder.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('startSingleUtteranceRecorder', () => {
  it('stops captured MediaStream tracks when new AudioContext() throws', async () => {
    const trackStop = vi.fn()
    const track = { readyState: 'live', muted: false, stop: trackStop }
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }),
      },
    })
    vi.stubGlobal('AudioContext', function ThrowingAudioContext() {
      throw new Error('AudioContext hardware blocked')
    })

    await expect(startSingleUtteranceRecorder()).rejects.toThrow('AudioContext hardware blocked')
    expect(trackStop).toHaveBeenCalledOnce()
  })

  it('flushes trailing AudioWorklet samples on stop() before releasing hardware and resolves on timeout', async () => {
    const trackStop = vi.fn()
    const track = { readyState: 'live', muted: false, stop: trackStop }
    const ctxClose = vi.fn(async () => {})
    const postedMessages: unknown[] = []
    let portOnMessage: ((event: MessageEvent) => void) | null = null
    let autoReplyFlush = true

    class FakeAudioWorkletNode {
      port = {
        set onmessage(handler: ((event: MessageEvent) => void) | null) {
          portOnMessage = handler
        },
        get onmessage() {
          return portOnMessage
        },
        postMessage: (data: unknown) => {
          postedMessages.push(data)
          if (data === 'flush' && autoReplyFlush) {
            queueMicrotask(() => {
              const tail = new Int16Array([321, -654]).buffer
              portOnMessage?.({ data: tail } as MessageEvent)
              portOnMessage?.({ data: 'flushed' } as MessageEvent)
            })
          }
        },
      }
      connect = vi.fn()
      disconnect = vi.fn()
    }

    class FakeAudioContext {
      state = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = {
        addModule: vi.fn(async () => {}),
      }
      resume = vi.fn(async () => {})
      close = ctxClose
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
    }

    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }),
      },
    })
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock-worklet'),
      revokeObjectURL: vi.fn(),
    })

    // Case 1: worklet replies with tail chunk + 'flushed' -> tail bytes preserved in returned base64
    const rec1 = await startSingleUtteranceRecorder()
    expect(trackStop).not.toHaveBeenCalled()
    const b64 = await rec1.stop()
    expect(postedMessages).toEqual(['flush'])
    const pcm = Buffer.from(b64, 'base64')
    expect(pcm.byteLength).toBe(4)
    expect(pcm.readInt16LE(0)).toBe(321)
    expect(pcm.readInt16LE(2)).toBe(-654)
    expect(trackStop).toHaveBeenCalledOnce()
    expect(ctxClose).toHaveBeenCalledOnce()

    // Case 2: unresponsive worklet falls back to ~50ms flush timeout cleanly
    vi.useFakeTimers()
    autoReplyFlush = false
    const rec2 = await startSingleUtteranceRecorder()
    const stopPromise = rec2.stop()
    await vi.advanceTimersByTimeAsync(60)
    await expect(stopPromise).resolves.toBe('')
    expect(trackStop).toHaveBeenCalledTimes(2)
  })

  it('initializes AudioContext and worklet concurrently with captureMicrophone and closes AudioContext when mic rejects', async () => {
    const events: string[] = []
    let rejectMic!: (error: Error) => void
    const micPromise = new Promise<MediaStream>((_resolve, reject) => { rejectMic = reject })
    const close = vi.fn(async () => {})
    const addModule = vi.fn(async () => { events.push('addModule') })

    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(() => {
          events.push('getUserMedia')
          return micPromise
        }),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule }
      resume = vi.fn(async () => {})
      close = close
    })
    vi.stubGlobal('AudioWorkletNode', vi.fn())
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:w'), revokeObjectURL: vi.fn() })

    const recording = startSingleUtteranceRecorder()
    await Promise.resolve()
    // addModule must already start before getUserMedia settles.
    expect(events).toEqual(['getUserMedia', 'addModule'])

    rejectMic(new DOMException('Permission denied', 'NotAllowedError'))
    await expect(recording).rejects.toThrow(/麦克风/)
    expect(close).toHaveBeenCalledOnce()
  })

  it('aborts startup via signal, bounds suspended AudioContext resume at 1500ms, and resolves empty on cancel during worklet flush', async () => {
    vi.useFakeTimers()
    const trackStop = vi.fn()
    const track = { readyState: 'live', muted: false, stop: trackStop }
    const ctxClose = vi.fn(async () => {})
    let releaseAddModule!: () => void
    const pendingAddModule = new Promise<void>((resolve) => { releaseAddModule = resolve })

    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state: AudioContextState = 'suspended'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn(() => pendingAddModule) }
      resume = vi.fn(() => new Promise<void>(() => {}))
      close = ctxClose
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: vi.fn() }
      connect = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() })

    // 1. AbortSignal during hung startup stops acquired mic tracks and closes AudioContext immediately.
    const abort = new AbortController()
    const abortedStart = startSingleUtteranceRecorder({ signal: abort.signal })
    await Promise.resolve()
    await Promise.resolve()
    abort.abort()
    await expect(abortedStart).rejects.toThrow(/aborted|cancelled/i)
    expect(trackStop).toHaveBeenCalledTimes(1)
    expect(ctxClose).toHaveBeenCalledTimes(1)
    releaseAddModule()
    await Promise.resolve()

    // 2. Suspended AudioContext whose resume() never settles rejects after 1500ms and releases tracks + context.
    const boundedStart = startSingleUtteranceRecorder()
    const boundedRejection = expect(boundedStart).rejects.toThrow(/suspended/i)
    let settled = false
    void boundedStart.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(1_499)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await boundedRejection
    expect(settled).toBe(true)
    expect(trackStop).toHaveBeenCalledTimes(2)
    expect(ctxClose).toHaveBeenCalledTimes(2)

    // 2b. Suspended AudioContext whose resume() resolves while still suspended fails immediately.
    vi.stubGlobal('AudioContext', class {
      state: AudioContextState = 'suspended'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) }
      resume = vi.fn().mockResolvedValue(undefined)
      close = ctxClose
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    await expect(startSingleUtteranceRecorder()).rejects.toThrow(/suspended/i)
    expect(trackStop).toHaveBeenCalledTimes(3)
    expect(ctxClose).toHaveBeenCalledTimes(3)

    // 3. Calling cancel() while stop() is awaiting worklet flush wakes stop(), discards buffered frames, and resolves ''.
    const portHolder: { onmessage: ((event: MessageEvent) => void) | null } = { onmessage: null }
    vi.stubGlobal('AudioContext', class {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) }
      resume = vi.fn().mockResolvedValue(undefined)
      close = ctxClose
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = {
        set onmessage(fn: ((event: MessageEvent) => void) | null) { portHolder.onmessage = fn },
        get onmessage() { return portHolder.onmessage },
        postMessage: vi.fn(),
      }
      connect = vi.fn()
      disconnect = vi.fn()
    })
    const rec = await startSingleUtteranceRecorder()
    portHolder.onmessage?.({ data: new Int16Array([500, -500]).buffer } as MessageEvent)
    const stopping = rec.stop()
    rec.cancel()
    await expect(stopping).resolves.toBe('')
    expect(trackStop).toHaveBeenCalledTimes(4)
    expect(ctxClose).toHaveBeenCalledTimes(4)
  })

  it('detaches worklet port handler/close and scriptProcessor onaudioprocess on stop() and cancel()', async () => {
    const track = { readyState: 'live', muted: false, stop: vi.fn() }
    const portClose = vi.fn()
    let portOnMessage: ((event: MessageEvent) => void) | null = null
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) }
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn(async () => {})
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = {
        set onmessage(fn: ((event: MessageEvent) => void) | null) { portOnMessage = fn },
        get onmessage() { return portOnMessage },
        postMessage: (data: unknown) => {
          if (data === 'flush') queueMicrotask(() => { portOnMessage?.({ data: 'flushed' } as MessageEvent) })
        },
        close: portClose,
      }
      connect = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() })

    const workletRec = await startSingleUtteranceRecorder()
    expect(portOnMessage).not.toBeNull()
    await workletRec.stop()
    expect(portOnMessage).toBeNull()
    expect(portClose).toHaveBeenCalledOnce()

    // Fallback ScriptProcessorNode path clears onaudioprocess on cancel().
    const scriptNode: { onaudioprocess: unknown; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> } = {
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    }
    vi.stubGlobal('AudioWorkletNode', undefined)
    vi.stubGlobal('AudioContext', class {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn(async () => {})
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => scriptNode)
    })

    const scriptRec = await startSingleUtteranceRecorder()
    expect(scriptNode.onaudioprocess).not.toBeNull()
    scriptRec.cancel()
    expect(scriptNode.onaudioprocess).toBeNull()
  })
})
