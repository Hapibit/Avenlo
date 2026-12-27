import { ASR_RECONNECT_DELAYS_MS, AsrReconnectBudget } from '../asr-reconnect-policy.js'
import { LiveVoiceError } from '../failure.js'
import { addBoundedSetEntry, briefErrorMessage, pickDefined } from '../host-utils.js'
import { createAliyunAsr, isAliyunSocketCloseTimeoutError } from '../aliyun/asr.js'
import { createAliyunTts } from '../aliyun/tts.js'
import { ALIYUN_TTS_SYSTEM_VOICES, ALIYUN_TTS_VOICE_MODEL } from '../aliyun/voices.js'
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderSession, VoiceProviderStart, VoiceProviderStatus } from './types.js'

/** 阿里云独立流式 ASR + CosyVoice TTS 会话提供方初始化参数。 */
export interface AliyunSessionVoiceProviderOptions {
  /** 解析百炼推理端点、API Key 与工作空间的回调。 */
  resolveConfig: () => AsrTtsConfig | Promise<AsrTtsConfig>
  /** 解析并核验目标 TTS 音色标识的回调。 */
  resolveVoice: (config: AsrTtsConfig, signal?: AbortSignal) => string | Promise<string>
  /** Optional Omni input transport. Only recognition and connection events are used. */
  recognition?: VoiceProvider
  /** 可选自定义 CosyVoice TTS 实例工厂，默认使用 {@link createAliyunTts}。 */
  createTts?: typeof createAliyunTts
}

interface AsrTtsConfig {
  baseUrl: string
  apiKey: string
  workspaceId?: string
}

interface ActiveTtsStream {
  readonly generation: number
  readonly responseId: string
  tts: ReturnType<typeof createAliyunTts> | undefined
  ready: boolean
  speculative: boolean
  finishing: boolean
  finished: boolean
  failure: Error | undefined
  readonly waiters: { resolve(): void; reject(error: Error): void }[]
}

/** 16 kHz 单声道 PCM16 重连预缓冲上限（约 2.5 秒音频）。 */
const ASR_RECONNECT_BUFFER_MAX_BYTES = 80_000

function shortCallTag(callId: string): string {
  const cleaned = callId.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12)
  return cleaned.length > 0 ? cleaned : 'call'
}

/** 识别和合成都交给阿里云，回复内容只由所属 Session 提供，支持按句流式复用同一 TTS 任务。 */
export class AliyunSessionVoiceProvider implements VoiceProvider {
  readonly kind = 'aliyun' as const
  readonly sessionOwned = true as const
  constructor(private readonly options: AliyunSessionVoiceProviderOptions) {}

  /**
   * 查询当前阿里云流式 ASR/TTS 配置与音色就绪状态。
   * @returns 提供方就绪状态与当前音色摘要。
   */
  async status(): Promise<VoiceProviderStatus> {
    const config = await this.options.resolveConfig()
    const voice = await this.options.resolveVoice(config)
    return {
      kind: this.kind,
      ready: Boolean(config.apiKey && voice),
      hasKey: Boolean(config.apiKey),
      voices: [],
      model: ALIYUN_TTS_VOICE_MODEL,
      voiceId: voice,
    }
  }

  /**
   * 启动绑定指定主会话的流式 ASR + TTS 通话实例。
   * @param input - 会话身份、音色与取消信号。
   * @param events - 通话事件与音频帧回调集合。
   * @returns 可预热、按句流式播报并可取消关闭的通话会话。
   */
  async start(input: VoiceProviderStart, events: VoiceProviderEvents): Promise<VoiceProviderSession> {
    input.signal.throwIfAborted()
    const config = await this.options.resolveConfig()
    const voice = await this.options.resolveVoice(config, input.signal)
    if (!config.apiKey || !voice) throw new Error('Aliyun ASR/TTS configuration is incomplete')
    if (input.signal.aborted) throw new Error('Voice session aborted')
    return this.startResolved(config, voice, input, events)
  }

  /**
   * 使用拨号阶段已解析并校验的配置与音色启动流式 ASR + TTS 通话实例，避免重复读盘与查音色。
   * @param resolved - 已解析的百炼推理配置与有效 TTS 音色标识。
   * @param input - 会话身份、音色与取消信号。
   * @param events - 通话事件与音频帧回调集合。
   * @returns 可预热、按句流式播报并可取消关闭的通话会话。
   */
  async startWithResolved(
    resolved: { readonly config: AsrTtsConfig; readonly voice: string },
    input: VoiceProviderStart,
    events: VoiceProviderEvents,
  ): Promise<VoiceProviderSession> {
    input.signal.throwIfAborted()
    if (!resolved.config.apiKey || !resolved.voice) throw new Error('Aliyun ASR/TTS configuration is incomplete')
    return this.startResolved(resolved.config, resolved.voice, input, events)
  }

  private async startResolved(
    config: AsrTtsConfig,
    voice: string,
    input: VoiceProviderStart,
    events: VoiceProviderEvents,
  ): Promise<VoiceProviderSession> {
    let openAsrSegmentId: string | undefined
    let startupAborted = false
    const recognition = await this.options.recognition?.start(input, {
      onEvent(event) {
        if (startupAborted) return
        if (event.type === 'user.speech.started' && event.itemId !== undefined) openAsrSegmentId = event.itemId
        if (event.type === 'session.started' || event.type === 'session.updated'
          || event.type === 'user.speech.started' || event.type === 'error'
          || (event.type === 'input_transcript.added' && event.item.snapshot === true)) events.onEvent(event)
      },
      onClose(reason) { if (!startupAborted) events.onClose(reason) },
      onSpeechStopped(itemId) {
        if (startupAborted) return
        if (itemId === undefined || openAsrSegmentId === itemId) openAsrSegmentId = undefined
        events.onSpeechStopped?.(itemId)
      },
      onSpeechProgress(itemId) { if (!startupAborted) events.onSpeechProgress?.(itemId) },
      onFinalTranscript(id, text) {
        if (startupAborted) return
        if (openAsrSegmentId === id) openAsrSegmentId = undefined
        events.onFinalTranscript?.(id, text)
      },
    })
    if (input.signal.aborted) {
      startupAborted = true
      await recognition?.close().catch((error: unknown) => {
        console.warn('[avenlo-voice] recognition close failed after startup abort', briefErrorMessage(error))
      })
      input.signal.throwIfAborted()
      throw new Error('Voice session aborted')
    }
    let closed = false
    let closing = false
    let generation = 0
    let closePromise: Promise<void> | undefined
    let rejectConnect: ((error: Error) => void) | undefined
    let asr: ReturnType<typeof createAliyunAsr> | undefined
    let retireCurrentAsrInstance: (() => void) | undefined
    let asrConnected = false
    let asrReconnecting = false
    const asrReconnectBudget = new AsrReconnectBudget()
    let asrReconnectTimer: ReturnType<typeof setTimeout> | undefined
    const retiringAsrCloses = new Set<Promise<void>>()
    let activeSpeech: ActiveTtsStream | undefined
    let preparingSpeech: { readonly responseId: string; readonly promise: Promise<ActiveTtsStream> } | undefined
    let pendingTtsClose: Promise<void> | undefined
    const finishedResponseIds = new Set<string>()
    const reconnectAudioBuffer: (Buffer | undefined)[] = []
    let reconnectAudioHead = 0
    let reconnectAudioBytes = 0

    const clearReconnectAudioBuffer = (): void => {
      reconnectAudioBuffer.length = 0
      reconnectAudioHead = 0
      reconnectAudioBytes = 0
    }

    const drainReconnectAudioBuffer = (): Buffer[] => {
      const out: Buffer[] = []
      for (let i = reconnectAudioHead; i < reconnectAudioBuffer.length; i += 1) {
        const chunk = reconnectAudioBuffer[i]
        if (chunk !== undefined) out.push(chunk)
      }
      clearReconnectAudioBuffer()
      return out
    }

    const enqueueReconnectAudio = (pcm: Buffer): void => {
      if (pcm.length === 0) return
      const copy = Buffer.from(pcm)
      const maxEven = ASR_RECONNECT_BUFFER_MAX_BYTES - (ASR_RECONNECT_BUFFER_MAX_BYTES % 2)
      if (copy.length >= ASR_RECONNECT_BUFFER_MAX_BYTES) {
        clearReconnectAudioBuffer()
        const evenLength = copy.length - (copy.length % 2)
        const tail = copy.subarray(Math.max(0, evenLength - maxEven), evenLength)
        if (tail.length > 0) {
          reconnectAudioBuffer.push(tail)
          reconnectAudioBytes = tail.length
        }
        return
      }
      while (reconnectAudioHead < reconnectAudioBuffer.length && reconnectAudioBytes + copy.length > ASR_RECONNECT_BUFFER_MAX_BYTES) {
        const dropped = reconnectAudioBuffer[reconnectAudioHead]
        reconnectAudioBuffer[reconnectAudioHead] = undefined
        reconnectAudioHead += 1
        reconnectAudioBytes -= dropped?.length ?? 0
      }
      if (reconnectAudioHead === reconnectAudioBuffer.length) {
        reconnectAudioBuffer.length = 0
        reconnectAudioHead = 0
      } else if (reconnectAudioHead >= 32 && reconnectAudioHead * 2 >= reconnectAudioBuffer.length) {
        reconnectAudioBuffer.splice(0, reconnectAudioHead)
        reconnectAudioHead = 0
      }
      reconnectAudioBuffer.push(copy)
      reconnectAudioBytes += copy.length
    }

    const isTerminated = (): boolean => closed || closing

    const rejectWaiters = (stream: ActiveTtsStream, error: Error): void => {
      for (const waiter of stream.waiters.splice(0)) waiter.reject(error)
    }

    const trackRetiringAsr = (instance: ReturnType<typeof createAliyunAsr>): void => {
      const pending = instance.close().catch((error: unknown) => {
        console.warn('[avenlo-voice] retiring ASR close failed:', briefErrorMessage(error))
      })
      retiringAsrCloses.add(pending)
      void pending.finally(() => { retiringAsrCloses.delete(pending) })
    }

    const trackPendingTtsClose = (closingStream: Promise<void>): void => {
      const combined = pendingTtsClose === undefined ? closingStream
        : Promise.allSettled([pendingTtsClose, closingStream]).then(() => undefined)
      const clear = (): void => { if (pendingTtsClose === trackedClose) pendingTtsClose = undefined }
      const trackedClose = combined.then(clear, clear)
      pendingTtsClose = trackedClose
    }

    const retireActiveAsr = (): void => {
      retireCurrentAsrInstance?.(); retireCurrentAsrInstance = undefined
      const prev = asr; asr = undefined
      if (prev !== undefined) trackRetiringAsr(prev)
      const openSegmentId = openAsrSegmentId
      if (openSegmentId !== undefined) {
        openAsrSegmentId = undefined
        if (!isTerminated()) events.onSpeechStopped?.(openSegmentId)
      }
    }

    const report = (error: Error): void => {
      if (isTerminated()) return
      const code = error instanceof LiveVoiceError ? error.code : undefined
      events.onEvent({ type: 'error', message: code === undefined ? 'Aliyun voice provider failed' : error.message, ...pickDefined({ code }) })
    }

    const cancelSpeech = async (): Promise<void> => {
      generation++; preparingSpeech = undefined
      const current = activeSpeech; activeSpeech = undefined
      if (current !== undefined) {
        const cancelled = new Error('Speech cancelled')
        current.failure ??= cancelled
        rejectWaiters(current, cancelled)
        const closingStream = current.tts?.close() ?? Promise.resolve()
        trackPendingTtsClose(closingStream)
        try { await closingStream } catch (error) {
          // An old TTS stream timing out (after forced terminate()) or failing close during an active call must never kill the call.
          if (isAliyunSocketCloseTimeoutError(error) || !isTerminated()) {
            console.warn('[avenlo-voice] old TTS stream close failed during cancellation', briefErrorMessage(error))
            return
          }
          throw error
        }
        return
      }
      if (pendingTtsClose !== undefined) await pendingTtsClose
    }

    const close = (): Promise<void> => {
      if (closePromise) return closePromise
      closing = true; closed = true; asrReconnecting = false; openAsrSegmentId = undefined
      asrReconnectBudget.reset()
      clearReconnectAudioBuffer()
      clearTimeout(asrReconnectTimer); asrReconnectTimer = undefined
      retireCurrentAsrInstance?.(); retireCurrentAsrInstance = undefined
      rejectConnect?.(new Error('Voice session closed')); rejectConnect = undefined
      input.signal.removeEventListener('abort', abort)
      closePromise = (async () => {
        const activeClose = recognition?.close() ?? asr?.close() ?? Promise.resolve()
        asr = undefined
        const results = await Promise.allSettled([cancelSpeech(), activeClose, ...retiringAsrCloses])
        const failed = results.find(result => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })()
      return closePromise
    }

    const abort = () => { void close().catch(() => { console.warn('[avenlo-voice] ASR/TTS close remains unconfirmed') }) }
    input.signal.addEventListener('abort', abort, { once: true })

    const isCurrentSpeech = (stream: ActiveTtsStream): boolean =>
      !isTerminated() && stream.generation === generation && activeSpeech === stream

    const waitReady = (stream: ActiveTtsStream): Promise<void> => {
      if (stream.failure !== undefined) return Promise.reject(stream.failure)
      if (!isCurrentSpeech(stream)) return Promise.reject(new Error('Speech cancelled'))
      if (stream.ready) return Promise.resolve()
      return new Promise<void>((resolve, reject) => { stream.waiters.push({ resolve, reject }) })
    }

    const holdsGeneration = (value: number): boolean => !isTerminated() && generation === value
    const buildTts = this.options.createTts ?? createAliyunTts
    const ensureStream = (responseId: string, speculative = false): Promise<ActiveTtsStream> => {
      if (isTerminated()) return Promise.reject(new Error('Voice session is closed'))
      if (finishedResponseIds.has(responseId)) return Promise.reject(new Error('Speech already finished'))
      if (activeSpeech !== undefined && activeSpeech.responseId === responseId && !activeSpeech.finishing && !activeSpeech.finished) {
        if (!speculative) activeSpeech.speculative = false
        return Promise.resolve(activeSpeech)
      }
      if (preparingSpeech?.responseId === responseId) {
        return preparingSpeech.promise.then((entry) => {
          if (!speculative) entry.speculative = false
          return entry
        })
      }
      const inFlight = (async (): Promise<ActiveTtsStream> => {
        if (activeSpeech !== undefined) {
          const operation = generation + 1
          await cancelSpeech()
          if (!holdsGeneration(operation)) throw new Error('Speech cancelled')
        } else {
          const operation = ++generation
          if (pendingTtsClose !== undefined) {
            await pendingTtsClose
            if (!holdsGeneration(operation)) throw new Error('Speech cancelled')
          }
        }
        if (finishedResponseIds.has(responseId)) throw new Error('Speech already finished')
        const current = generation
        const entry: ActiveTtsStream = {
          generation: current, responseId, tts: undefined, ready: false, speculative,
          finishing: false, finished: false, failure: undefined, waiters: [],
        }
        activeSpeech = entry
        let closeStarted = false
        const closeEntryAsync = (): void => {
          if (closeStarted || entry.tts === undefined) return
          closeStarted = true; trackPendingTtsClose(entry.tts.close())
        }
        try {
          entry.tts = buildTts({
            baseUrl: config.baseUrl, apiKey: config.apiKey, voice,
            ...(ALIYUN_TTS_SYSTEM_VOICES.some(item => item === voice) ? {} : pickDefined({ workspaceId: config.workspaceId })),
            onReady: () => {
              if (isTerminated() || current !== generation || activeSpeech !== entry) {
                rejectWaiters(entry, new Error('Speech cancelled')); return
              }
              entry.ready = true
              for (const waiter of entry.waiters.splice(0)) waiter.resolve()
            },
            onAudio: (pcm) => { if (!isTerminated() && current === generation && !entry.finished) events.onAudio?.(pcm, responseId) },
            onFinished: () => {
              if (entry.finished) return
              entry.finished = true
              if (responseId.length > 0) addBoundedSetEntry(finishedResponseIds, responseId, 512)
              rejectWaiters(entry, new Error('Speech finished before ready'))
              if (!isTerminated() && current === generation) {
                if (activeSpeech === entry) { activeSpeech = undefined; closeEntryAsync() }
                events.onSpeechFinished?.(responseId)
              }
            },
            onError: (error) => {
              if (current === generation && !entry.finished) {
                if (activeSpeech === entry) { activeSpeech = undefined; closeEntryAsync() }
                entry.failure = error; rejectWaiters(entry, error)
                if (!entry.speculative) report(error)
              }
            },
          })
          if ((entry.finished || entry.failure !== undefined) && activeSpeech !== entry) closeEntryAsync()
        } catch (error) {
          if (activeSpeech === entry) activeSpeech = undefined
          const err = error instanceof Error ? error : new Error(String(error))
          entry.failure = err; rejectWaiters(entry, err); throw err
        }
        return entry
      })()
      const clearPreparing = () => { if (preparingSpeech?.promise === inFlight) preparingSpeech = undefined }
      void inFlight.then(clearPreparing, clearPreparing)
      preparingSpeech = { responseId, promise: inFlight }
      return inFlight
    }

    const prepareSpeech = (responseId: string): Promise<void> => {
      if (isTerminated() || responseId.length === 0 || finishedResponseIds.has(responseId)) return Promise.resolve()
      if (activeSpeech !== undefined && activeSpeech.responseId === responseId && !activeSpeech.finishing && !activeSpeech.finished) {
        return Promise.resolve()
      }
      return ensureStream(responseId, true).then(() => undefined, () => {
        // Cancelled or superseded pre-warm streams clean up via cancelSpeech / onError.
      })
    }

    const speakSegment = async (text: string, responseId: string, options?: { finish?: boolean }): Promise<void> => {
      const stream = await ensureStream(responseId)
      await waitReady(stream)
      if (!isCurrentSpeech(stream)) throw new Error('Speech cancelled')
      if (text.length > 0) stream.tts?.speak(text)
      if (options?.finish === true && !stream.finishing) {
        stream.finishing = true
        stream.tts?.finish()
      }
    }

    const finishSpeech = async (responseId: string): Promise<void> => {
      const stream = activeSpeech
      const canFinish = (candidate: ActiveTtsStream): boolean => !candidate.finishing && !candidate.finished
      if (stream === undefined || stream.responseId !== responseId || !canFinish(stream)) return
      await waitReady(stream)
      if (!isCurrentSpeech(stream) || !canFinish(stream)) return
      stream.finishing = true
      stream.tts?.finish()
    }

    const handleAsrInterruption = (error: Error, closeReason: string): boolean => {
      if (!asrConnected) {
        const pending = rejectConnect
        if (pending !== undefined) {
          rejectConnect = undefined
          pending(error)
        }
        return false
      }
      if (isTerminated()) return false
      const next = asrReconnectBudget.nextRetry(error, ASR_RECONNECT_DELAYS_MS)
      if (next !== undefined) {
        retireActiveAsr()
        asrReconnecting = true
        clearTimeout(asrReconnectTimer)
        asrReconnectTimer = setTimeout(() => {
          asrReconnectTimer = undefined
          if (isTerminated()) return
          try {
            mountAsr()
          } catch (mountError) {
            handleAsrInterruption(
              mountError instanceof Error ? mountError : new Error(String(mountError)),
              closeReason,
            )
          }
        }, next.delayMs)
        asrReconnectTimer.unref()
        return true
      }
      asrReconnecting = false
      clearReconnectAudioBuffer()
      retireActiveAsr()
      if (closeReason === 'ASR failed') report(error)
      if (!isTerminated()) events.onClose(closeReason)
      return false
    }

    const mountAsr = (onInitialReady?: () => void): void => {
      const slot: { retired: boolean; instance: ReturnType<typeof createAliyunAsr> | undefined } = {
        retired: false,
        instance: undefined,
      }
      const isCurrentInstance = (): boolean =>
        !slot.retired && !isTerminated() && (slot.instance === undefined || asr === slot.instance)
      const created = createAliyunAsr({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        ...(config.workspaceId === undefined ? {} : { workspaceId: config.workspaceId }),
        onReady: () => {
          if (!isCurrentInstance()) return
          if (!asrConnected) {
            if (rejectConnect === undefined) return
            asrConnected = true
            asrReconnectBudget.markReady()
            rejectConnect = undefined
            events.onEvent({ type: 'session.started', session: { id: input.realtimeSessionId } })
            const initialBuffered = drainReconnectAudioBuffer()
            for (const chunk of initialBuffered) {
              if (!isCurrentInstance()) break
              try { created.appendPcm(chunk) } catch { break }
            }
            onInitialReady?.()
            return
          }
          const attempt = asrReconnectBudget.attempt
          asrReconnecting = false
          asrReconnectBudget.markReady()
          console.warn(
            `[avenlo-voice] trace call=${shortCallTag(input.realtimeSessionId)} mode=session `
            + `stage=asr_reconnected attempt=${attempt} ts=${Date.now()}`,
          )
          const bufferedAudio = drainReconnectAudioBuffer()
          for (const [index, chunk] of bufferedAudio.entries()) {
            if (!isCurrentInstance()) break
            try {
              created.appendPcm(chunk)
            } catch (flushError) {
              slot.retired = true
              const retrying = handleAsrInterruption(
                flushError instanceof Error ? flushError : new Error(String(flushError)),
                'ASR failed',
              )
              if (retrying) {
                for (const unsent of bufferedAudio.slice(index)) enqueueReconnectAudio(unsent)
              }
              break
            }
          }
        },
        onSpeechStart: (segmentId) => {
          if (isCurrentInstance()) {
            openAsrSegmentId = segmentId
            events.onEvent({ type: 'user.speech.started', itemId: segmentId })
          }
        },
        onSpeechProgress: (segmentId) => {
          if (isCurrentInstance()) events.onSpeechProgress?.(segmentId)
        },
        onPartial: (text, segmentId) => {
          if (isCurrentInstance()) {
            events.onEvent({ type: 'input_transcript.added', item: { text, snapshot: true, itemId: segmentId } })
          }
        },
        onFinal: (text, segmentId) => {
          if (isCurrentInstance()) {
            if (openAsrSegmentId === segmentId) openAsrSegmentId = undefined
            events.onFinalTranscript?.(segmentId, text)
          }
        },
        onFinished: () => {
          if (!isCurrentInstance()) return
          slot.retired = true
          handleAsrInterruption(new Error('Aliyun ASR finished unexpectedly'), 'ASR finished')
        },
        onError: (error) => {
          if (!isCurrentInstance()) return
          slot.retired = true
          handleAsrInterruption(error, 'ASR failed')
        },
      })
      slot.instance = created
      if (!slot.retired && !isTerminated()) {
        asr = created
        retireCurrentAsrInstance = () => { slot.retired = true }
      } else {
        trackRetiringAsr(created)
      }
    }

    return {
      kind: 'aliyun', callId: input.realtimeSessionId, transport: 'aliyun-websocket', sessionOwned: true,
      connect: () => recognition?.connect() ?? new Promise<void>((resolve, reject) => {
        if (isTerminated() || asr !== undefined || asrConnected) {
          reject(new Error('Voice session is closed or already connected')); return
        }
        rejectConnect = reject
        try { mountAsr(resolve) } catch (error) {
          rejectConnect = undefined
          reject(error instanceof Error ? error : new Error('ASR failed to connect'))
        }
      }),
      send: async (message) => { if (message.type === 'session.close') await close() },
      sendAudio: async (pcm) => {
        if (isTerminated()) throw new Error('ASR is not connected')
        if (recognition !== undefined) { await recognition.sendAudio(pcm); return }
        if (asrReconnecting || (!asrConnected && rejectConnect !== undefined)) { enqueueReconnectAudio(pcm); return }
        if (asr !== undefined) {
          try {
            asr.appendPcm(pcm)
            return
          } catch (appendError) {
            const retrying = handleAsrInterruption(
              appendError instanceof Error ? appendError : new Error(String(appendError)),
              'ASR failed',
            )
            if (retrying) { enqueueReconnectAudio(pcm); return }
            throw appendError
          }
        }
        throw new Error('ASR is not connected')
      },
      prepareSpeech, speak: (text, responseId) => speakSegment(text, responseId, { finish: true }),
      speakSegment, finishSpeech, cancelSpeech, close,
    }
  }
}
