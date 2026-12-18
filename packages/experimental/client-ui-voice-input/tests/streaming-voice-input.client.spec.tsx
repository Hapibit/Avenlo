// @vitest-environment jsdom
/** True full-streaming composer voice input with live partial captions and seamless MediaRecorder fallback. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SpeechProviderId, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { VoiceInput, type VoiceInputProps } from '../src/client/VoiceInput.tsx'
import { Recording } from '../src/client/audio.ts'
import type { SpeechReadiness } from '../src/client/readiness.ts'
import { zh } from '../src/client/locales.ts'

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const providerId = 'sensevoice-local' as SpeechProviderId
const fallbackTranscript: Transcript = { text: '回退批量转写文本', audioSeconds: 1.5, inferenceSeconds: 0.3 }

function installStreamingEnv(options: {
  wsBehavior: 'ready' | 'api-key-required' | 'network-error'
  doneText?: string
  useWorklet?: boolean
}) {
  const trackStop = vi.fn()
  const closeAudioCtx = vi.fn(async () => {})
  const offline = vi.fn(function Offline() {
    return {
      destination: {},
      createBufferSource: () => ({ buffer: null, connect() {}, start() {} }),
      startRendering: vi.fn(async () => ({ getChannelData: () => new Float32Array([0.2, -0.2]) })),
    }
  })
  const decodeAudioData = vi.fn(async () => ({ duration: 1 }))

  class FakeMediaRecorder {
    state = 'inactive'
    mimeType = 'audio/webm'
    ondataavailable?: (event: { data: Blob }) => void
    onstop?: () => void
    onerror?: () => void
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(['fallback-audio']) })
        this.onstop?.()
      })
    }
  }

  let workletOnMessage: ((event: MessageEvent) => void) | null = null
  let scriptOnAudioProcess: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null

  class FakeAudioWorkletNode {
    port = {
      set onmessage(fn: ((event: MessageEvent) => void) | null) { workletOnMessage = fn },
      get onmessage() { return workletOnMessage },
      postMessage: (data: unknown) => {
        if (data === 'flush') {
          queueMicrotask(() => {
            workletOnMessage?.({ data: new Int16Array([256, -256]).buffer } as MessageEvent)
            workletOnMessage?.({ data: 'flushed' } as MessageEvent)
          })
        }
      },
      close: vi.fn(),
    }
    connect = vi.fn()
    disconnect = vi.fn()
  }

  const audioTrack = Object.assign(new EventTarget(), {
    stop: trackStop,
    label: 'Streaming Mic',
    getSettings: (): MediaTrackSettings => ({ groupId: 'g1' }),
  })
  const stream = { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => stream) } })
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  vi.stubGlobal('OfflineAudioContext', offline)
  vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })

  const useWorklet = options.useWorklet !== false
  vi.stubGlobal('AudioContext', function FakeAudioContext() {
    return {
      state: 'running',
      sampleRate: 16_000,
      destination: {},
      close: closeAudioCtx,
      decodeAudioData,
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({
        fftSize: 256,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getFloatTimeDomainData: (buf: Float32Array) => { buf.fill(0.2) },
      }),
      createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
      ...(useWorklet
        ? { audioWorklet: { addModule: vi.fn(async () => {}) } }
        : {
          createScriptProcessor: () => ({
            set onaudioprocess(fn: typeof scriptOnAudioProcess) { scriptOnAudioProcess = fn },
            get onaudioprocess() { return scriptOnAudioProcess },
            connect: vi.fn(),
            disconnect: vi.fn(),
          }),
        }),
    }
  })
  if (useWorklet) {
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:composer-stream'),
      revokeObjectURL: vi.fn(),
    }))
  } else {
    vi.stubGlobal('AudioWorkletNode', undefined)
  }

  const sockets: FakeStreamingWs[] = []
  class FakeStreamingWs extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSING = 2
    readonly CLOSED = 3
    readyState = 0
    binaryType = 'blob'
    sent: Array<string | ArrayBuffer> = []
    close = vi.fn(() => { this.readyState = 3 })
    send = vi.fn((data: string | ArrayBuffer) => {
      this.sent.push(data)
      if (typeof data === 'string' && data.includes('"finish"')) {
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'done', text: options.doneText ?? '流式识别完成文本' }),
          }))
        })
      }
    })
    constructor(readonly url: string) {
      super()
      sockets.push(this)
      queueMicrotask(() => {
        if (options.wsBehavior === 'network-error') {
          this.readyState = 3
          this.dispatchEvent(new Event('error'))
          this.dispatchEvent(new Event('close'))
          return
        }
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
        if (options.wsBehavior === 'api-key-required') {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', code: 'API_KEY_REQUIRED', message: 'API key missing' }),
          }))
          this.readyState = 3
          this.dispatchEvent(new Event('close'))
          return
        }
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready' }) }))
      })
    }
  }
  vi.stubGlobal('WebSocket', FakeStreamingWs)

  return {
    sockets,
    trackStop,
    closeAudioCtx,
    offline,
    decodeAudioData,
    emitWorkletPcm: (pcm: ArrayBuffer) => { workletOnMessage?.({ data: pcm } as MessageEvent) },
    emitScriptSamples: (samples: Float32Array) => {
      scriptOnAudioProcess?.({ inputBuffer: { getChannelData: () => samples } })
    },
  }
}

function renderComposerVoice() {
  const inputActions = {
    notify: vi.fn(),
    captureInsertion: vi.fn(() => ({ start: 0, end: 0, draftRev: 1 })),
    insertText: vi.fn(() => true),
    setDraft: vi.fn(),
    persistDraft: vi.fn(),
    addAttachments: vi.fn(() => true),
    removeAttachment: vi.fn(),
    pruneAttachments: vi.fn(),
    submit: vi.fn(),
  }
  const readiness = createSnapshotStore<SpeechReadiness>({
    connected: true,
    error: null,
    catalog: {
      providers: [{ id: providerId, name: 'SenseVoiceSmall', location: 'host-local', languages: ['auto', 'zh'], preparation: { phase: 'ready' } }],
      selection: { providerId, language: 'auto' },
      maxAudioBytes: 1_000_000,
      maxDurationSeconds: 120,
    },
  })
  const transcribe = vi.fn<(request: unknown, signal: AbortSignal) => Promise<RemoteResult<Transcript>>>(
    async () => ({ ok: true, value: fallbackTranscript }),
  )
  const props: VoiceInputProps = {
    sessionId: 'stream-session' as SessionId,
    inputActions,
    transcribe,
    locked: false,
    onActiveChange: vi.fn(),
    openSettings: vi.fn(),
    prepare: vi.fn(async () => {}),
    cancelPreparation: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    selectMicrophone: vi.fn(),
    useMicrophoneDevice: bindSnapshotSelector(createSnapshotStore({ id: '', label: '' })),
    useSpeechReadiness: bindSnapshotSelector(readiness),
    createRecording: () => new Recording(() => {}),
    t: makeTranslate(zh, commonZh),
  }
  const view = render(<VoiceInput {...props} />)
  return { view, inputActions, transcribe, props }
}

describe('Composer VoiceInput full-streaming ASR and fallback', () => {
  it('streams 40ms PCM16 live, displays real-time partial text alongside Waveform, and inserts final text on stop with zero WAV/RPC upload', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready', doneText: '帮我查一下最新的提交记录' })
    const ui = renderComposerVoice()

    fireEvent.click(screen.getByRole('button', { name: zh.start }))
    await screen.findByRole('button', { name: zh.stop })
    await waitFor(() => { expect(env.sockets).toHaveLength(1) })
    expect(env.sockets[0]?.url).toBe('ws://127.0.0.1:4321/plugins/avenlo-voice/asr-stream')

    // Emit live 40ms 16kHz PCM16 frame -> forwarded over WS immediately
    const frame = new Int16Array(640).fill(512).buffer
    env.emitWorkletPcm(frame)
    await waitFor(() => {
      expect(env.sockets[0]?.sent.some(item => item instanceof ArrayBuffer && item.byteLength === 1280)).toBe(true)
    })

    // Server sends live streaming partial updates -> displayed live alongside Waveform
    act(() => {
      env.sockets[0]?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'partial', text: '帮我查一下' }),
      }))
    })
    expect(screen.getByRole('img', { name: zh.recording })).toBeTruthy()
    expect(screen.getByText('帮我查一下')).toBeTruthy()

    act(() => {
      env.sockets[0]?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'partial', text: '帮我查一下最新的' }),
      }))
    })
    expect(screen.getByText('帮我查一下最新的')).toBeTruthy()

    // Stop sends { type: 'finish' }, receives { type: 'done', text }, skips WAV encode & transcribe() RPC!
    fireEvent.click(screen.getByRole('button', { name: zh.stop }))
    await waitFor(() => {
      expect(ui.inputActions.insertText).toHaveBeenCalledWith('帮我查一下最新的提交记录', { start: 0, end: 0, draftRev: 1 })
    })
    expect(ui.transcribe).not.toHaveBeenCalled()
    expect(env.offline).not.toHaveBeenCalled()
    expect(env.decodeAudioData).not.toHaveBeenCalled()
    expect(env.trackStop).toHaveBeenCalled()
    const sent = env.sockets[0]?.sent ?? []
    const tailIndex = sent.findIndex(item => item instanceof ArrayBuffer && item.byteLength === 4)
    const finishIndex = sent.findIndex(item => typeof item === 'string' && item.includes('"finish"'))
    expect(tailIndex).toBeGreaterThanOrEqual(0)
    expect(finishIndex).toBeGreaterThan(tailIndex)
  })

  it('supports ScriptProcessor fallback resampling in streaming mode when AudioWorklet is unavailable', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready', doneText: '脚本处理器识别成功', useWorklet: false })
    const ui = renderComposerVoice()

    fireEvent.click(screen.getByRole('button', { name: zh.start }))
    await screen.findByRole('button', { name: zh.stop })
    await waitFor(() => { expect(env.sockets).toHaveLength(1) })

    env.emitScriptSamples(new Float32Array(640).fill(0.25))
    await waitFor(() => {
      expect(env.sockets[0]?.sent.some(item => item instanceof ArrayBuffer && item.byteLength === 1280)).toBe(true)
    })

    fireEvent.click(screen.getByRole('button', { name: zh.stop }))
    await waitFor(() => {
      expect(ui.inputActions.insertText).toHaveBeenCalledWith('脚本处理器识别成功', { start: 0, end: 0, draftRev: 1 })
    })
    expect(ui.transcribe).not.toHaveBeenCalled()
  })

  it.each(['api-key-required', 'network-error'] as const)(
    'seamlessly falls back to MediaRecorder + transcribe() RPC when streaming WS fails (%s)',
    async (wsBehavior) => {
      const env = installStreamingEnv({ wsBehavior })
      const ui = renderComposerVoice()

      fireEvent.click(screen.getByRole('button', { name: zh.start }))
      await screen.findByRole('button', { name: zh.stop })
      await act(async () => {})

      // No user-visible error while recording; stopping completes via MediaRecorder + transcribe()!
      expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: zh.stop }))

      await waitFor(() => {
        expect(ui.transcribe).toHaveBeenCalledTimes(1)
        expect(ui.inputActions.insertText).toHaveBeenCalledWith(fallbackTranscript.text, { start: 0, end: 0, draftRev: 1 })
      })
      expect(env.offline).toHaveBeenCalled()
    },
  )

  it('closes streaming WebSocket and clears partial text immediately on cancel', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready' })
    const ui = renderComposerVoice()

    fireEvent.click(screen.getByRole('button', { name: zh.start }))
    await screen.findByRole('button', { name: zh.stop })
    await waitFor(() => { expect(env.sockets).toHaveLength(1) })

    act(() => {
      env.sockets[0]?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'partial', text: '临时取消文本' }),
      }))
    })
    expect(screen.getByText('临时取消文本')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    await screen.findByRole('button', { name: zh.start })
    expect(env.sockets[0]?.close).toHaveBeenCalled()
    expect(env.trackStop).toHaveBeenCalled()
    expect(ui.inputActions.insertText).not.toHaveBeenCalled()
    expect(ui.transcribe).not.toHaveBeenCalled()
  })

  it('BRK-6 & BRK-7: falls back to intact MediaRecorder batch transcription when WS fails or sends error during finish', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready' })
    const ui = renderComposerVoice()

    fireEvent.click(screen.getByRole('button', { name: zh.start }))
    await screen.findByRole('button', { name: zh.stop })
    await waitFor(() => { expect(env.sockets).toHaveLength(1) })

    const ws = env.sockets[0]!
    // Emit partial text, then make WS respond with { type: 'error' } when { type: 'finish' } arrives
    act(() => {
      ws.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'partial', text: '帮我把' }),
      }))
    })
    ws.send.mockImplementation((data: string | ArrayBuffer) => {
      ws.sent.push(data)
      if (typeof data === 'string' && data.includes('"finish"')) {
        queueMicrotask(() => {
          ws.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', code: 'ASR_SEND_FAILED', message: 'upstream crashed' }),
          }))
        })
      }
    })

    // Stop MUST NOT truncate to '帮我把' and MUST NOT lose MediaRecorder with RecordingError: empty!
    fireEvent.click(screen.getByRole('button', { name: zh.stop }))
    await waitFor(() => {
      expect(ui.transcribe).toHaveBeenCalledTimes(1)
      expect(ui.inputActions.insertText).toHaveBeenCalledWith(fallbackTranscript.text, { start: 0, end: 0, draftRev: 1 })
    })
  })

  it('does not mount AudioWorklet after fallback or premature done, and logs dispose failures after interruption', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready' })
    let workletConnected = 0
    let sinkConnected = 0
    let resolveAddModule!: () => void
    const pendingAddModule = new Promise<void>((resolve) => { resolveAddModule = resolve })
    const closeAudioCtx = vi.fn(async () => {})

    vi.stubGlobal('AudioContext', function DelayedWorkletContext() {
      return {
        state: 'running',
        sampleRate: 16_000,
        destination: {},
        close: closeAudioCtx,
        decodeAudioData: env.decodeAudioData,
        createMediaStreamSource: () => ({
          connect: (target: unknown) => {
            if (typeof AudioWorkletNode === 'function' && target instanceof AudioWorkletNode) {
              workletConnected += 1
            }
          },
          disconnect: vi.fn(),
        }),
        createAnalyser: () => ({
          fftSize: 256,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getFloatTimeDomainData: (buf: Float32Array) => { buf.fill(0.1) },
        }),
        createGain: () => ({ gain: { value: 1 }, connect: () => { sinkConnected += 1 }, disconnect: vi.fn() }),
        audioWorklet: { addModule: () => pendingAddModule },
      }
    })

    const rec = new Recording(() => {})
    await rec.start(undefined, { enabled: true })
    await waitFor(() => { expect(rec.isStreaming()).toBe(true) })
    const ws = env.sockets[0]!
    ws.send.mockImplementation((data: string | ArrayBuffer) => {
      ws.sent.push(data)
      if (typeof data === 'string' && data.includes('"finish"')) {
        queueMicrotask(() => {
          ws.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', code: 'ASR_FAILED', message: 'boom' }),
          }))
        })
      }
    })

    expect(await rec.stopStreaming()).toEqual({ mode: 'fallback' })
    expect(ws.close).toHaveBeenCalled()
    resolveAddModule()
    await act(async () => { await Promise.resolve() })
    expect(workletConnected).toBe(0)
    expect(sinkConnected).toBe(0)
    await rec.dispose()

    // Premature `done` before finish() transitions straight to closed and skips late AudioWorklet mounting.
    let resolveAddModule2!: () => void
    const pendingAddModule2 = new Promise<void>((resolve) => { resolveAddModule2 = resolve })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('AudioContext', function DelayedWorkletContext2() {
      return {
        state: 'running',
        sampleRate: 16_000,
        destination: {},
        close: async () => { throw new Error('close boom') },
        decodeAudioData: env.decodeAudioData,
        createMediaStreamSource: () => ({
          connect: (target: unknown) => {
            if (typeof AudioWorkletNode === 'function' && target instanceof AudioWorkletNode) {
              workletConnected += 1
            }
          },
          disconnect: vi.fn(),
        }),
        createAnalyser: () => ({
          fftSize: 256,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getFloatTimeDomainData: (buf: Float32Array) => { buf.fill(0.1) },
        }),
        createGain: () => ({ gain: { value: 1 }, connect: () => { sinkConnected += 1 }, disconnect: vi.fn() }),
        audioWorklet: { addModule: () => pendingAddModule2 },
      }
    })

    const rec2 = new Recording(() => {})
    await rec2.start(undefined, { enabled: true })
    await waitFor(() => { expect(rec2.isStreaming()).toBe(true) })
    const ws2 = env.sockets[1]!
    ws2.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'done', text: 'premature' }) }))
    expect(rec2.isStreaming()).toBe(false)
    expect(ws2.close).toHaveBeenCalled()
    resolveAddModule2()
    await act(async () => { await Promise.resolve() })
    expect(workletConnected).toBe(0)
    expect(sinkConnected).toBe(0)

    const track = (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0]!
    track.dispatchEvent(new Event('ended'))
    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(
        'Speech recording disposal failed after interruption',
        expect.objectContaining({ message: 'close boom' }),
      )
    })
  })

  it('flushes partial ScriptProcessor tail PCM16 during finishing before finish and drops frames after close', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready', doneText: '尾帧完整', useWorklet: false })
    const rec = new Recording(() => {})
    await rec.start(undefined, { enabled: true })
    await waitFor(() => { expect(rec.isStreaming()).toBe(true) })

    // Push 100 samples (< 640-sample frame) so resampler holds a partial tail until finish().
    env.emitScriptSamples(new Float32Array(100).fill(0.25))
    const ws = env.sockets[0]!
    expect(ws.sent.some(item => item instanceof ArrayBuffer)).toBe(false)

    expect(await rec.stopStreaming()).toEqual({ mode: 'streamed', text: '尾帧完整' })
    const tailIndex = ws.sent.findIndex(item => item instanceof ArrayBuffer && item.byteLength === 200)
    const finishIndex = ws.sent.findIndex(item => typeof item === 'string' && item.includes('"finish"'))
    expect(tailIndex).toBeGreaterThanOrEqual(0)
    expect(finishIndex).toBeGreaterThan(tailIndex)

    const sentAfterClose = ws.sent.length
    env.emitScriptSamples(new Float32Array(640).fill(0.25))
    expect(ws.sent).toHaveLength(sentAfterClose)
    await rec.dispose()
  })

  it('closes the live streaming WebSocket when Recording.dispose() runs during pending finish()', async () => {
    const env = installStreamingEnv({ wsBehavior: 'ready' })
    const rec = new Recording(() => {})
    await rec.start(undefined, { enabled: true })
    await waitFor(() => { expect(rec.isStreaming()).toBe(true) })

    const ws = env.sockets[0]!
    // Swallow { type: 'finish' } without sending 'done' so finish() remains pending.
    ws.send.mockImplementation((data: string | ArrayBuffer) => { ws.sent.push(data) })

    const stopping = rec.stopStreaming()
    await waitFor(() => {
      expect(ws.sent.some(item => typeof item === 'string' && item.includes('"finish"'))).toBe(true)
    })
    expect(ws.close).not.toHaveBeenCalled()

    await rec.dispose()
    expect(ws.close).toHaveBeenCalledWith(1000)
    await expect(stopping).resolves.toEqual({ mode: 'fallback' })
  })
})
