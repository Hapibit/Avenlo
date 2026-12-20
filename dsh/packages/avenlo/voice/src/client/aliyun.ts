import { isPlainRecord, pickDefined } from '@deepseek-ai/dsh-client-ui-primitives'
import { LIVE_AUDIO_ROUTE } from '../ids.js'
import { LiveCallError } from './api.js'
import {
  addWorkletModule,
  closeSocketQuietly,
  createMonoWorkletNode,
  detachWorkletPort,
  disconnectAudioNode,
  linkAbortSignal,
  logAudioFallback,
  Pcm16CaptureResampler,
  shortTraceCallId,
  stopAudioNode,
  stopMediaStream,
} from './audio-utils.js'
import {
  addBoundedSet,
  CAPTURE_PROCESSOR,
  CAPTURE_WORKLET_SOURCE,
  raceWithAbort,
  throwIfAborted,
  waitForSocketOpen,
  type PreparedCapture,
} from './capture-prepare.js'
import { rmsFromAnalyser, rmsFromPcm16, smoothLevel } from './levels.js'
import { captureMicrophone } from './microphone.js'

/** 阿里云实时语音输入：16 kHz 单声道 PCM16。 */
export const ALIYUN_INPUT_SAMPLE_RATE = 16_000
/** 阿里云实时语音输出：24 kHz 单声道 PCM16。 */
export const ALIYUN_OUTPUT_SAMPLE_RATE = 24_000

/** 上行积压超过 1 MB（约 32 秒音频）时丢弃新帧，避免弱网下无限排队。 */
const MAX_SOCKET_BACKLOG_BYTES = 1_000_000
const SUSPENDED_BACKLOG_LIMIT_SEC = 2.0
const IDLE_PLAYBACK_LEAD_SEC = 0.045
const UNDERRUN_WINDOW_SEC = 0.012
const UNDERRUN_LEAD_SEC = 0.004
const UNDERRUN_RAMP_SEC = 0.002
const FADE_STOP_SEC = 0.012
const INPUT_LEVEL_INTERVAL_MS = 80

function retireSegments(segments: readonly QueuedSegment[], scopePrefix: string): void {
  for (const seg of segments) {
    stopAudioNode(seg.node, `${scopePrefix} stop skipped`)
    disconnectAudioNode(seg.node, `${scopePrefix} disconnect skipped`)
  }
}

interface MaybeRampingGainParam {
  value?: number
  setValueAtTime?: (value: number, startTime: number) => unknown
  linearRampToValueAtTime?: (value: number, endTime: number) => unknown
  cancelScheduledValues?: (cancelTime: number) => unknown
}

interface MaybeGainNode {
  gain?: MaybeRampingGainParam
  connect(destination: AudioNode | AudioDestinationNode): void
  disconnect(): void
}

interface MaybeListenableTrack {
  addEventListener?: MediaStreamTrack['addEventListener']
  removeEventListener?: MediaStreamTrack['removeEventListener']
}

/** 阿里云 WebSocket 音频对端：麦克风采集、上行编码、下行播放与静音控制。 */
export interface AliyunPeer {
  readonly localStream: MediaStream
  readonly captureLabel: string
  isMicrophoneUsable(): boolean
  /** 当前是否有尚未播完的下行排期音频。 */
  isPlayingOutput(): boolean
  /** 返回 AudioContext 下行硬件输出延迟估计（毫秒），用于回声尾音窗口补偿。 */
  getOutputLatencyMs?(): number
  /** 停止上行音频，但保留 WebSocket 与音频上下文；恢复时立即可继续发送。 */
  setMuted(muted: boolean): void
  /** 清空已排队但尚未播放完的下行音频。 */
  clearPlayback(): void
  /** 向音频 WebSocket 回报指定响应音频已全部播放排空。 */
  reportPlaybackDrained(responseId: string): void
  /** 保留当前麦克风流与 AudioContext 并重建音频 WebSocket 连接。 */
  reconnectSocket(): Promise<void>
  close(): void
}

export interface AliyunPeerOptions {
  /** 由会话在用户手势内建立并释放的麦克风与播放上下文。 */
  context: AudioContext
  callToken: string
  /** 通话标识，用于关联下行播放追踪日志。 */
  callId?: string | undefined
  /** 服务端下发的音频通道路径；缺省使用插件的标准音频路径。 */
  audioPath?: string | undefined
  signal?: AbortSignal
  /** 与信令拨号并发预热后的麦克风与 AudioWorklet 句柄（若提前打开）。 */
  preparedCapture?: PreparedCapture | undefined
  /** 建连窗口内先闭嘴，避免接通前的环境噪声被当成用户输入。 */
  startMuted?: boolean
  /** Only desktop calls signal input barriers to the host over the ordered audio transport. */
  skydive?: boolean
  /** 上行 16 kHz PCM16 帧按 ~80 ms 节流计算的平滑输入电平（0–1），静音时跳过。 */
  onInputLevel?(level: number): void
  /** 下行 PCM 实时播放电平回调（0–1）；队列排空或清空时归零。 */
  onOutputLevel?(level: number): void
  /** 麦克风音轨意外结束（ended）时回调。 */
  onMicrophoneEnded?(reason: string): void
  /** 麦克风音轨被系统/硬件静音或恢复（mute/unmute）时回调。 */
  onMicrophoneMuted?(muted: boolean): void
  /** 首段可听下行音频开始播放时回调。 */
  onPlaybackStart?(this: void, info: {
    callId?: string
    turn: number
    audioState: AudioContextState
    scheduledAtTs?: number
    startedAtTs?: number
  }): void
  /** 下行播放队列全部耗尽时回调，携带刚刚播完的响应标识（若存在）。 */
  onPlaybackIdle?(responseId?: string): void
  /** WebSocket 非主动关闭（error/close）时回调。 */
  onClose?(reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }): void
}

type PlaybackTraceState = {
  callId: string
  turn: number
  mode: string
  turnStartTs?: number
  firstPcmTs?: number
  scheduledLogged: boolean
  scheduledAtTs?: number
  audioStartCtx?: number
  startLogged: boolean
  audibleLogged: boolean
}

type QueuedSegment = {
  start: number
  end: number
  duration: number
  rms: number
  node: AudioBufferSourceNode
  buffer: AudioBuffer
  responseId?: string
  trace?: PlaybackTraceState
}

type SuspendedSegment = {
  buffer: AudioBuffer
  duration: number
  rms: number
  responseId?: string
  trace?: PlaybackTraceState
}

/** 音频升级走与 Gateway 流相同的 Host，网页环境使用文档的固定入口目录。 */
export function liveAudioSocketUrl(audioPath: string | undefined, callToken: string): string {
  const rawTransport: unknown = Reflect.get(globalThis, '__DSH_TRANSPORT__')
  const streamBaseUrl = isPlainRecord(rawTransport) && typeof rawTransport.streamBaseUrl === 'string'
    ? rawTransport.streamBaseUrl
    : undefined
  let url: URL
  try {
    const route = audioPath ?? LIVE_AUDIO_ROUTE
    // Older Voice hosts returned an absolute app route key.
    const reference = route.startsWith('/') && !route.startsWith('//') ? route.slice(1) : route
    url = new URL(reference, streamBaseUrl ?? document.baseURI)
  } catch (error) {
    logAudioFallback('liveAudioSocketUrl parse failed', error)
    throw new LiveCallError('Invalid live voice audio endpoint.', 'signaling')
  }
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new LiveCallError('Unsupported live voice audio endpoint protocol.', 'signaling')
  }
  url.searchParams.set('call', callToken)
  return url.toString()
}

/**
 * 建立阿里云 WebSocket 音频通路。
 *
 * 并行启动麦克风采集、AudioWorklet/ScriptProcessor 准备与音频 WebSocket 建连，
 * 任一失败时立刻释放其余已建资源并优先抛出 MicrophoneAccessError。
 * 上行 Float32→16 kHz PCM16 每 40 ms 一帧，下行 24 kHz PCM16 排队播放。
 */
export async function createAliyunPeer(options: AliyunPeerOptions): Promise<AliyunPeer> {
  const socketUrl = liveAudioSocketUrl(options.audioPath, options.callToken)
  throwIfAborted(options.signal)
  const { context } = options
  let localStream: MediaStream | undefined
  let audioTrack: MediaStreamTrack | undefined
  let captureLabel = ''
  let socket: WebSocket | undefined
  let detachSocketListeners: (() => void) | undefined
  let captureNode: AudioWorkletNode | undefined
  /* oxlint-disable-next-line typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
  let processor: ScriptProcessorNode | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let sinkNode: GainNode | undefined
  let playbackGain: GainNode | undefined
  let closedByUs = false
  let peerReturned = false
  let muted = options.startMuted ?? false
  let captureEpoch = 0
  let readyEpoch = 0
  const resetCapture = (): void => {
    if (!options.skydive) return
    captureEpoch++
    if (captureNode) captureNode.port.postMessage({ resetEpoch: captureEpoch })
    else readyEpoch = captureEpoch
  }
  let nextStart = 0
  let dropInboundUntil = 0
  let smoothedOutput = 0
  let smoothedInput = 0
  let lastInputLevelAt = 0
  let outputMeterTimer: ReturnType<typeof setTimeout> | undefined
  let pendingTrace: PlaybackTraceState | undefined
  let inboundResponseId: string | undefined
  let wasSuspended = context.state === 'suspended'
  let suspendedOverflowed = false
  const speechFinishedResponseIds = new Set<string>()
  const drainedNotified = new Set<string>()
  const cancelledResponseIds = new Set<string>()
  const scheduled = new Set<AudioBufferSourceNode>()
  const queuedSegments: QueuedSegment[] = []
  const suspendedTail: SuspendedSegment[] = []
  const retiringCleanups = new Set<() => void>()
  let outputAnalyser: AnalyserNode | undefined
  let outputBuffer: Uint8Array<ArrayBuffer> | undefined
  if (typeof context.createAnalyser === 'function') {
    try {
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.5
      analyser.connect(context.destination)
      outputAnalyser = analyser
      outputBuffer = new Uint8Array(new ArrayBuffer(analyser.fftSize))
    } catch (error) {
      logAudioFallback('output analyser initialization degraded', error)
      outputAnalyser = undefined
      outputBuffer = undefined
    }
  }
  const outputDestination: AudioNode | AudioDestinationNode = outputAnalyser ?? context.destination

  const createPlaybackGain = (): GainNode | undefined => {
    if (typeof context.createGain !== 'function') return undefined
    const gain = context.createGain()
    const maybe: MaybeGainNode = gain
    if (maybe.gain !== undefined) {
      if (typeof maybe.gain.setValueAtTime === 'function') {
        try {
          maybe.gain.setValueAtTime(1, context.currentTime)
        } catch (error) {
          logAudioFallback('playback gain setValueAtTime fallback to .value', error)
          maybe.gain.value = 1
        }
      } else {
        maybe.gain.value = 1
      }
    }
    maybe.connect(outputDestination)
    return gain
  }
  playbackGain = createPlaybackGain()

  const isDisposed = (): boolean => closedByUs

  const hasPendingSegmentsFor = (responseId: string): boolean =>
    queuedSegments.some(seg => seg.responseId === responseId)
    || suspendedTail.some(seg => seg.responseId === responseId)

  const acceptResponseId = (responseId: string): void => {
    if (!cancelledResponseIds.has(responseId) && responseId !== inboundResponseId) {
      dropInboundUntil = 0
    }
    inboundResponseId = responseId
  }

  const reportPlaybackDrained = (responseId: string): void => {
    if (!responseId || isDisposed() || drainedNotified.has(responseId)) return
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) return
    addBoundedSet(drainedNotified, responseId, 16)
    try {
      socket.send(JSON.stringify({ type: 'playback-drained', responseId }))
    } catch (error) {
      // Ignore send failure on a closing transport.
      logAudioFallback('playback-drained send skipped on closing socket', error)
    }
  }

  const stopOutputMeter = (emitZero: boolean, fromClear = false, drainedId?: string): void => {
    if (outputMeterTimer !== undefined) {
      globalThis.clearTimeout(outputMeterTimer)
      outputMeterTimer = undefined
    }
    smoothedOutput = 0
    if (emitZero) {
      options.onOutputLevel?.(0)
      if (!fromClear && drainedId !== undefined) {
        reportPlaybackDrained(drainedId)
        options.onPlaybackIdle?.(drainedId)
      } else {
        options.onPlaybackIdle?.()
      }
    }
  }

  const sampleOutput = (): void => {
    outputMeterTimer = undefined
    if (closedByUs || context.state !== 'running') return
    const now = context.currentTime
    if (scheduled.size === 0) {
      if (suspendedTail.length === 0) stopOutputMeter(true, true)
      return
    }
    // Check active/future segments without mutating queuedSegments; only 'ended' / clearPlayback retire nodes.
    const remainingSegments = now > 0
      ? queuedSegments.filter(seg => seg.end > now)
      : queuedSegments
    if (remainingSegments.length === 0) {
      smoothedOutput = 0
      options.onOutputLevel?.(0)
      outputMeterTimer = globalThis.setTimeout(sampleOutput, 50)
      return
    }
    const activeSeg = remainingSegments.find(seg => seg.start <= now + 0.06 && seg.end > now)
      ?? remainingSegments.at(0)
    let analyserRms: number | undefined
    if (outputAnalyser !== undefined && outputBuffer !== undefined) {
      try {
        analyserRms = rmsFromAnalyser(outputAnalyser, outputBuffer)
      } catch (error) {
        // Fallback to direct PCM RMS.
        logAudioFallback('output analyser RMS read fallback', error)
        analyserRms = undefined
      }
    }
    const targetRms = Math.max(activeSeg?.rms ?? 0, analyserRms ?? 0)
    const traceSeg = (activeSeg?.trace !== undefined && activeSeg.rms > 0.0005
      ? activeSeg
      : remainingSegments.find(seg => seg.trace !== undefined && seg.rms > 0.0005 && seg.start <= now + 0.06 && seg.end > now))
      ?? activeSeg
      ?? remainingSegments.find(seg => seg.trace !== undefined)
    recordPlaybackTrace(context, now, traceSeg, analyserRms, options.onPlaybackStart)
    smoothedOutput = smoothLevel(smoothedOutput, targetRms, 0.55, 0.25)
    options.onOutputLevel?.(smoothedOutput < 0.004 ? 0 : smoothedOutput)
    outputMeterTimer = globalThis.setTimeout(sampleOutput, 50)
  }

  const syncOutputState = (): void => {
    if (context.state === 'running') {
      flushSuspendedTail()
      if (scheduled.size > 0 && outputMeterTimer === undefined) sampleOutput()
      return
    }
    wasSuspended = true
    stopOutputMeter(false)
    options.onOutputLevel?.(0)
  }
  context.addEventListener('statechange', syncOutputState)

  const sendFrame = (frame: ArrayBuffer): void => {
    if (muted || closedByUs || readyEpoch !== captureEpoch) return
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) return
    socket.send(frame)
  }

  const handleInputFrame = (frame: ArrayBuffer): void => {
    if (muted || closedByUs || readyEpoch !== captureEpoch) {
      smoothedInput = 0
      return
    }
    if (options.onInputLevel !== undefined && frame.byteLength >= 2) {
      const samples = new Int16Array(frame, 0, Math.floor(frame.byteLength / 2))
      smoothedInput = smoothLevel(smoothedInput, rmsFromPcm16(samples))
      const now = performance.now()
      if (now - lastInputLevelAt >= INPUT_LEVEL_INTERVAL_MS) {
        lastInputLevelAt = now
        options.onInputLevel(smoothedInput)
      }
    }
    sendFrame(frame)
  }

  const clearPlayback = (acceptNewAudioImmediately = false): void => {
    // In-flight response.audio.delta frames arrive after a barge-in; drop that
    // tail briefly so the cancelled answer cannot keep talking.
    dropInboundUntil = acceptNewAudioImmediately ? 0 : performance.now() + 700
    if (!acceptNewAudioImmediately) {
      addBoundedSet(cancelledResponseIds, inboundResponseId, 16)
      for (const seg of queuedSegments) addBoundedSet(cancelledResponseIds, seg.responseId, 16)
      for (const seg of suspendedTail) addBoundedSet(cancelledResponseIds, seg.responseId, 16)
    }
    pendingTrace = undefined
    inboundResponseId = undefined
    speechFinishedResponseIds.clear()
    // Clear scheduled BEFORE stopping nodes so synchronous or async 'ended' events exit early.
    const nodesToStop = [...scheduled]
    scheduled.clear()
    queuedSegments.length = 0
    suspendedTail.length = 0
    suspendedOverflowed = false
    nextStart = 0
    const retiringGain = playbackGain
    playbackGain = isDisposed() ? undefined : createPlaybackGain()
    const maybeRetiring: MaybeGainNode | undefined = retiringGain
    const canRampFade = !isDisposed()
      && context.state === 'running'
      && nodesToStop.length > 0
      && maybeRetiring !== undefined
      && typeof maybeRetiring.gain?.setValueAtTime === 'function'
      && typeof maybeRetiring.gain.linearRampToValueAtTime === 'function'

    if (canRampFade) {
      const now = context.currentTime
      const param = maybeRetiring.gain
      if (param !== undefined && typeof param.setValueAtTime === 'function' && typeof param.linearRampToValueAtTime === 'function') {
        try {
          param.cancelScheduledValues?.(now)
          const currentValue = typeof param.value === 'number' ? param.value : 1
          param.setValueAtTime(currentValue, now)
          param.linearRampToValueAtTime(0, now + FADE_STOP_SEC)
        } catch (error) {
          // Ignore ramp errors on closing or fake AudioParams.
          logAudioFallback('gain ramp on playback clear skipped', error)
        }
      }
      for (const node of nodesToStop) {
        try {
          node.stop(now + FADE_STOP_SEC)
        } catch (rampStopErr) {
          logAudioFallback('faded node.stop fallback to immediate stop', rampStopErr)
          stopAudioNode(node, 'immediate node.stop skipped')
        }
      }
      const cleanup = (): void => {
        retiringCleanups.delete(cleanup)
        globalThis.clearTimeout(timer)
        for (const node of nodesToStop) {
          disconnectAudioNode(node, 'retiring node disconnect skipped')
        }
        disconnectAudioNode(maybeRetiring, 'retiring gain disconnect skipped')
      }
      const timer = globalThis.setTimeout(cleanup, 25)
      retiringCleanups.add(cleanup)
    } else {
      for (const node of nodesToStop) {
        stopAudioNode(node, 'unstarted/ended node stop skipped')
        disconnectAudioNode(node, 'node disconnect skipped')
      }
      disconnectAudioNode(maybeRetiring, 'gain disconnect skipped')
    }
    stopOutputMeter(true, true)
  }

  let firstSetupError: Error | undefined
  const peerAbort = new AbortController()
  const detachOuterAbort = linkAbortSignal(options.signal, () => { peerAbort.abort() })

  const onTrackEnded = (): void => {
    if (isDisposed()) return
    if (!peerReturned) {
      if (firstSetupError === undefined) firstSetupError = new LiveCallError('Microphone track ended.', 'media')
      peerAbort.abort()
      return
    }
    options.onMicrophoneEnded?.('麦克风连接已断开，通话已结束。')
  }
  const onTrackMute = (): void => {
    if (isDisposed()) return
    options.onMicrophoneMuted?.(true)
  }
  const onTrackUnmute = (): void => {
    if (isDisposed()) return
    options.onMicrophoneMuted?.(false)
  }

  const dispose = (): void => {
    if (closedByUs) return
    closedByUs = true
    peerAbort.abort()
    detachOuterAbort()
    clearPlayback()
    for (const cleanup of [...retiringCleanups]) cleanup()
    retiringCleanups.clear()
    disconnectAudioNode(playbackGain, 'dispose playbackGain disconnect skipped')
    playbackGain = undefined
    disconnectAudioNode(outputAnalyser, 'dispose outputAnalyser disconnect skipped')
    detachSocketListeners?.()
    detachSocketListeners = undefined
    closeSocketQuietly(socket, 'dispose audio socket close skipped', 1000)
    if (captureNode !== undefined) {
      detachWorkletPort(captureNode.port, 'dispose capture worklet port close skipped')
      captureNode.disconnect()
    }
    if (processor !== undefined) {
      /* oxlint-disable-next-line typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
      processor.onaudioprocess = null
      processor.disconnect()
    }
    sourceNode?.disconnect()
    sinkNode?.disconnect()
    if (audioTrack !== undefined) {
      const listenable: MaybeListenableTrack = audioTrack
      if (typeof listenable.removeEventListener === 'function') {
        listenable.removeEventListener('ended', onTrackEnded)
        listenable.removeEventListener('mute', onTrackMute)
        listenable.removeEventListener('unmute', onTrackUnmute)
      }
    }
    stopMediaStream(localStream)
    context.removeEventListener('statechange', syncOutputState)
  }

  const createDecodedSegment = (samples: Int16Array): { buffer: AudioBuffer; rms: number } => {
    const buffer = context.createBuffer(1, samples.length, ALIYUN_OUTPUT_SAMPLE_RATE)
    const channel = buffer.getChannelData(0)
    for (let index = 0; index < samples.length; index += 1) {
      channel[index] = (samples[index] ?? 0) / 0x8000
    }
    return { buffer, rms: rmsFromPcm16(samples) }
  }

  const mountScheduledSegment = (
    buffer: AudioBuffer,
    rms: number,
    segmentResponseId: string | undefined,
    activeTrace: PlaybackTraceState | undefined,
    allowUnderrunSmoothing: boolean,
  ): void => {
    const now = context.currentTime
    const isUnderrun = allowUnderrunSmoothing
      && nextStart > 0
      && nextStart <= now
      && (now - nextStart) < UNDERRUN_WINDOW_SEC
    const start = nextStart > now
      ? nextStart
      : isUnderrun
        ? now + UNDERRUN_LEAD_SEC
        : now + IDLE_PLAYBACK_LEAD_SEC
    if (isUnderrun) {
      const channel = buffer.getChannelData(0)
      const rampSamples = Math.min(Math.floor(channel.length / 2), Math.round(ALIYUN_OUTPUT_SAMPLE_RATE * UNDERRUN_RAMP_SEC))
      for (let idx = 0; idx < rampSamples; idx += 1) {
        const gain = (idx + 1) / (rampSamples + 1)
        channel[idx] = (channel[idx] ?? 0) * gain
        const tailIndex = channel.length - 1 - idx
        channel[tailIndex] = (channel[tailIndex] ?? 0) * gain
      }
    }
    const node = context.createBufferSource()
    node.buffer = buffer
    node.connect(playbackGain ?? outputDestination)
    const scheduleLeadMs = Math.max(0, Math.round((start - now) * 1000))
    const end = start + buffer.duration
    node.start(start)
    nextStart = end
    scheduled.add(node)
    if (segmentResponseId !== undefined) drainedNotified.delete(segmentResponseId)
    queuedSegments.push({
      start,
      end,
      duration: buffer.duration,
      rms,
      node,
      buffer,
      ...pickDefined({ responseId: segmentResponseId, trace: activeTrace }),
    })
    if (activeTrace !== undefined && !activeTrace.scheduledLogged && rms > 0.0005) {
      const scheduledAt = Date.now()
      activeTrace.scheduledLogged = true
      activeTrace.scheduledAtTs = scheduledAt
      const traceCall = shortTraceCallId(activeTrace.callId)
      const elapsedMeta = formatElapsedParts(activeTrace, scheduledAt).join(' ')
      const latencyMeta = formatLatencyMeta(context)
      console.info(
        `[avenlo-voice] trace call=${traceCall} turn=${activeTrace.turn} mode=${activeTrace.mode} `
        + `stage=client_play_scheduled ts=${scheduledAt} ${elapsedMeta} scheduleLeadMs=${scheduleLeadMs} `
        + `${latencyMeta} rms=${rms.toFixed(4)} audioState=${context.state}`,
      )
    }
    node.addEventListener('ended', () => {
      if (!scheduled.delete(node)) return
      let finishedResponseId: string | undefined
      const segIdx = queuedSegments.findIndex(item => item.node === node)
      const removed = segIdx >= 0 ? queuedSegments.at(segIdx) : undefined
      if (removed !== undefined) {
        finishedResponseId = removed.responseId
        queuedSegments.splice(segIdx, 1)
      }
      node.disconnect()
      if (
        finishedResponseId !== undefined
        && !hasPendingSegmentsFor(finishedResponseId)
        && speechFinishedResponseIds.has(finishedResponseId)
      ) {
        reportPlaybackDrained(finishedResponseId)
      }
      if (scheduled.size === 0 && suspendedTail.length === 0) {
        stopOutputMeter(true, false, finishedResponseId)
      }
    })
    if (outputMeterTimer === undefined) sampleOutput()
  }

  const trimSuspendedBacklog = (incomingDuration: number): void => {
    const evictedIds = new Set<string>()
    let suspendedSec = suspendedTail.reduce((sum, item) => sum + item.duration, 0)
    const now = context.currentTime
    let preSuspendSec = queuedSegments.reduce((sum, item) => sum + Math.max(0, item.end - Math.max(now, item.start)), 0)
    while (suspendedTail.length > 0 && preSuspendSec + suspendedSec + incomingDuration > SUSPENDED_BACKLOG_LIMIT_SEC) {
      const dropped = suspendedTail.shift()
      if (dropped !== undefined) {
        suspendedSec = Math.max(0, suspendedSec - dropped.duration)
        if (dropped.responseId !== undefined) evictedIds.add(dropped.responseId)
      }
    }
    while (queuedSegments.length > 0 && preSuspendSec + suspendedSec + incomingDuration > SUSPENDED_BACKLOG_LIMIT_SEC) {
      const dropped = queuedSegments.shift()
      if (dropped === undefined) break
      preSuspendSec = Math.max(0, preSuspendSec - Math.max(0, dropped.end - Math.max(now, dropped.start)))
      scheduled.delete(dropped.node)
      stopAudioNode(dropped.node, 'evicted segment stop skipped')
      disconnectAudioNode(dropped.node, 'evicted segment disconnect skipped')
      if (dropped.responseId !== undefined) evictedIds.add(dropped.responseId)
      if (queuedSegments.length === 0) nextStart = 0
    }
    for (const evictedId of evictedIds) {
      if (!hasPendingSegmentsFor(evictedId) && speechFinishedResponseIds.has(evictedId)) {
        reportPlaybackDrained(evictedId)
      }
    }
  }

  const realignQueuedAfterResume = (now: number): void => {
    if (queuedSegments.length === 0) return
    const needsRealign = suspendedOverflowed || queuedSegments.some(seg => seg.end <= now)
    if (!needsRealign) return
    const preserved = queuedSegments.splice(0)
    scheduled.clear()
    nextStart = now + IDLE_PLAYBACK_LEAD_SEC
    retireSegments(preserved, 'realign segment')
    for (const seg of preserved) {
      mountScheduledSegment(seg.buffer, seg.rms, seg.responseId, seg.trace, false)
    }
  }

  const flushSuspendedTail = (): void => {
    if (isDisposed() || context.state !== 'running') return
    if (wasSuspended) {
      realignQueuedAfterResume(context.currentTime)
    }
    wasSuspended = false
    suspendedOverflowed = false
    if (suspendedTail.length === 0) return
    const pending = suspendedTail.splice(0)
    if (nextStart <= context.currentTime) nextStart = 0
    for (const seg of pending) {
      mountScheduledSegment(seg.buffer, seg.rms, seg.responseId, seg.trace, false)
    }
  }

  const schedulePcm16 = (data: ArrayBuffer): void => {
    if (data.byteLength < 2) return
    if (performance.now() < dropInboundUntil) return
    const segmentResponseId = inboundResponseId
    if (segmentResponseId !== undefined && cancelledResponseIds.has(segmentResponseId)) return
    const activeTrace = pendingTrace
    if (context.state === 'suspended') {
      wasSuspended = true
      const allSamples = new Int16Array(data, 0, Math.floor(data.byteLength / 2))
      const maxSamples = Math.max(1, Math.floor(SUSPENDED_BACKLOG_LIMIT_SEC * ALIYUN_OUTPUT_SAMPLE_RATE))
      const samples = allSamples.length > maxSamples
        ? allSamples.subarray(allSamples.length - maxSamples)
        : allSamples
      const { buffer, rms } = createDecodedSegment(samples)
      const now = context.currentTime
      const preSuspendSec = queuedSegments.reduce((sum, item) => sum + Math.max(0, item.end - Math.max(now, item.start)), 0)
      const suspendedSec = suspendedTail.reduce((sum, item) => sum + item.duration, 0)
      if (!suspendedOverflowed && suspendedTail.length === 0 && preSuspendSec + buffer.duration <= SUSPENDED_BACKLOG_LIMIT_SEC + 0.001) {
        mountScheduledSegment(buffer, rms, segmentResponseId, activeTrace, false)
        return
      }
      suspendedOverflowed = true
      if (queuedSegments.length > 0 && suspendedSec + preSuspendSec > 0) {
        const moved = queuedSegments.splice(0)
        scheduled.clear()
        nextStart = 0
        retireSegments(moved, 'suspended tail segment')
        for (const item of moved) {
          suspendedTail.push({
            buffer: item.buffer,
            duration: item.duration,
            rms: item.rms,
            ...pickDefined({ responseId: item.responseId, trace: item.trace }),
          })
        }
      }
      trimSuspendedBacklog(buffer.duration)
      if (segmentResponseId !== undefined) drainedNotified.delete(segmentResponseId)
      suspendedTail.push({
        buffer,
        duration: buffer.duration,
        rms,
        ...pickDefined({ responseId: segmentResponseId, trace: activeTrace }),
      })
      return
    }
    flushSuspendedTail()
    const samples = new Int16Array(data, 0, Math.floor(data.byteLength / 2))
    const { buffer, rms } = createDecodedSegment(samples)
    mountScheduledSegment(buffer, rms, segmentResponseId, activeTrace, true)
  }

  const openAudioSocket = async (connectSignal: AbortSignal | undefined = options.signal): Promise<void> => {
    if (isDisposed()) throw new LiveCallError('Live voice audio channel closed.', 'network')
    throwIfAborted(connectSignal)
    const prevSocket = socket
    detachSocketListeners?.()
    detachSocketListeners = undefined
    if (prevSocket !== undefined) {
      socket = undefined
      closeSocketQuietly(prevSocket, 'previous audio socket close skipped', 1000)
    }
    let nextSocket: WebSocket
    try {
      nextSocket = new WebSocket(socketUrl)
    } catch (error) {
      logAudioFallback('audio WebSocket construction failed', error)
      throw new LiveCallError('Could not open the live voice audio channel.', 'signaling')
    }
    nextSocket.binaryType = 'arraybuffer'
    socket = nextSocket
    // 先挂监听再等 open：避免 open 与首帧/断线之间丢事件。
    let opened = false
    let closeNotified = false
    const notifyClosed = (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }): void => {
      if (isDisposed() || !opened || closeNotified || socket !== nextSocket) return
      closeNotified = true
      clearPlayback()
      if (!peerReturned) {
        if (firstSetupError === undefined) firstSetupError = new LiveCallError(reason, 'network')
        peerAbort.abort()
        return
      }
      options.onClose?.(reason, detail)
    }
    const handleControlMessage = (control: Record<string, unknown>): void => {
      switch (control.type) {
        case 'clear-audio':
          clearPlayback(control.acceptNewAudioImmediately === true)
          return
        case 'playback-response':
          if (typeof control.responseId === 'string' && control.responseId.length > 0) {
            acceptResponseId(control.responseId)
          }
          return
        case 'speech-finished': {
          if (typeof control.responseId !== 'string' || control.responseId.length === 0) return
          const finishedId = control.responseId
          addBoundedSet(speechFinishedResponseIds, finishedId, 32)
          if (inboundResponseId === undefined) {
            for (const seg of queuedSegments) seg.responseId ??= finishedId
            for (const seg of suspendedTail) seg.responseId ??= finishedId
          }
          if (!hasPendingSegmentsFor(finishedId)) {
            drainedNotified.delete(finishedId)
            reportPlaybackDrained(finishedId)
            if (scheduled.size === 0 && suspendedTail.length === 0) options.onPlaybackIdle?.(finishedId)
          }
          return
        }
        case 'playback-trace': {
          if (typeof control.turn !== 'number') return
          if (typeof control.responseId === 'string' && control.responseId.length > 0) {
            acceptResponseId(control.responseId)
          }
          const turnStartTs = typeof control.turnStartTs === 'number' && Number.isFinite(control.turnStartTs)
            ? control.turnStartTs
            : undefined
          const firstPcmTs = typeof control.firstPcmTs === 'number' && Number.isFinite(control.firstPcmTs)
            ? control.firstPcmTs
            : undefined
          pendingTrace = {
            callId: typeof control.callId === 'string' && control.callId.length > 0
              ? control.callId
              : (options.callId ?? 'unknown'),
            turn: control.turn,
            mode: typeof control.mode === 'string' && control.mode.length > 0 ? control.mode : 'unknown',
            ...pickDefined({ turnStartTs, firstPcmTs }),
            scheduledLogged: false,
            startLogged: false,
            audibleLogged: false,
          }
        }
      }
    }
    const onMessage = (event: MessageEvent): void => {
      if (isDisposed() || socket !== nextSocket) return
      if (typeof event.data === 'string') {
        try {
          const parsed: unknown = JSON.parse(event.data)
          // Only the server's ordered, generation-filtered stream can make this guarantee.
          if (isPlainRecord(parsed)) handleControlMessage(parsed)
        } catch (error) {
          // Non-JSON text frames carry no control meaning.
          if (!(error instanceof SyntaxError)) logAudioFallback('audio control frame handling skipped', error)
        }
        return
      }
      if (event.data instanceof ArrayBuffer) schedulePcm16(event.data)
    }
    const onError = (): void => {
      notifyClosed('阿里云音频通道出错')
    }
    const onClose = (event: CloseEvent): void => {
      const serverClosed = event.code === 1000 && event.reason === 'call closed'
      notifyClosed(`阿里云音频通道已断开（${event.code}）`, { code: event.code, serverClosed })
    }
    nextSocket.addEventListener('message', onMessage)
    nextSocket.addEventListener('error', onError)
    nextSocket.addEventListener('close', onClose)
    const detach = (): void => {
      nextSocket.removeEventListener('message', onMessage)
      nextSocket.removeEventListener('error', onError)
      nextSocket.removeEventListener('close', onClose)
    }
    detachSocketListeners = detach
    try {
      await waitForSocketOpen(nextSocket, connectSignal)
      if (isDisposed() || socket !== nextSocket) {
        throw new LiveCallError('Live voice audio channel closed.', 'network')
      }
      if (options.skydive) {
        if (peerReturned) resetCapture()
        nextSocket.send(JSON.stringify({ type: 'skydive-input', muted }))
      }
    } catch (error) {
      detach()
      if (detachSocketListeners === detach) detachSocketListeners = undefined
      if (socket === nextSocket) socket = undefined
      closeSocketQuietly(nextSocket, 'pending socket close after open failure skipped')
      throw error
    }
    opened = true
    dropInboundUntil = 0
  }

  let micAccessError: Error | undefined
  const recordSetupError = (error: unknown): never => {
    if (error instanceof Error && error.name === 'MicrophoneAccessError') {
      micAccessError = error
    } else if (firstSetupError === undefined && !peerAbort.signal.aborted) {
      firstSetupError = error instanceof Error ? error : new Error(String(error))
    }
    peerAbort.abort()
    throw error
  }
  try {
    const micTask = (options.preparedCapture !== undefined
      ? options.preparedCapture.consumeStream().then(stream => stream ?? captureMicrophone(peerAbort.signal))
      : captureMicrophone(peerAbort.signal)
    ).then((stream) => {
      if (isDisposed() || peerAbort.signal.aborted) {
        stopMediaStream(stream)
        throw new Error('Live voice start was cancelled')
      }
      const track = stream.getAudioTracks().at(0)
      if (track === undefined) {
        stopMediaStream(stream)
        throw new Error('Microphone track is missing')
      }
      if (track.readyState === 'ended') {
        stopMediaStream(stream)
        throw new LiveCallError('Microphone track ended.', 'media')
      }
      localStream = stream
      audioTrack = track
      captureLabel = track.label || track.getSettings().deviceId || ''
      const listenable: MaybeListenableTrack = track
      if (typeof listenable.addEventListener === 'function') {
        listenable.addEventListener('ended', onTrackEnded)
        listenable.addEventListener('mute', onTrackMute)
        listenable.addEventListener('unmute', onTrackUnmute)
      }
    }).catch(recordSetupError)

    const captureGraphTask = (async (): Promise<void> => {
      // 零增益汇点只负责让采集图保持运行；不会把麦克风回放给扬声器。
      sinkNode = context.createGain()
      sinkNode.gain.value = 0
      sinkNode.connect(context.destination)
      try {
        const workletPrepared = options.preparedCapture !== undefined
          && await raceWithAbort(options.preparedCapture.workletReady, peerAbort.signal)
        const workletPromise = createWorkletCapture(context, handleInputFrame, workletPrepared, (epoch) => {
          if (epoch === captureEpoch) readyEpoch = epoch
        })
        void workletPromise.then((lateWorklet) => {
          if (peerAbort.signal.aborted || isDisposed()) {
            detachWorkletPort(lateWorklet.port, 'late worklet port close skipped')
            lateWorklet.disconnect()
          }
        }, (error: unknown) => {
          logAudioFallback('late worklet capture aborted', error)
        })
        captureNode = await raceWithAbort(workletPromise, peerAbort.signal)
      } catch (error) {
        if (peerAbort.signal.aborted || isDisposed()) throw error
        processor = createScriptProcessorCapture(context, handleInputFrame, () => captureEpoch)
      }
    })().catch(recordSetupError)

    const socketTask = openAudioSocket(peerAbort.signal).catch(recordSetupError)

    const settled = await Promise.allSettled([micTask, captureGraphTask, socketTask])
    if (micAccessError !== undefined) throw micAccessError
    if (options.signal?.aborted) throw new Error('Live voice start was cancelled')
    if (settled.some(result => result.status === 'rejected')) {
      const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      throw firstSetupError ?? (rejected?.reason instanceof Error ? rejected.reason : new Error(String(rejected?.reason)))
    }
    if (firstSetupError !== undefined) throw firstSetupError
    throwIfAborted(options.signal)

    const readyStream = localStream
    const readyTrack = audioTrack
    if (readyStream === undefined || readyTrack === undefined || readyTrack.readyState === 'ended') {
      throw new LiveCallError('Microphone track ended.', 'media')
    }
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      throw new LiveCallError('Live voice audio channel closed.', 'network')
    }
    if (options.skydive) readyTrack.enabled = !muted
    sourceNode = context.createMediaStreamSource(readyStream)
    const activeCapture = captureNode ?? processor
    if (activeCapture === undefined || sinkNode === undefined) {
      throw new Error('Audio capture graph unavailable')
    }
    sourceNode.connect(activeCapture)
    activeCapture.connect(sinkNode)
    peerReturned = true
    detachOuterAbort()

    return {
      localStream: readyStream,
      captureLabel,
      isMicrophoneUsable: () => readyTrack.readyState === 'live' && !readyTrack.muted,
      isPlayingOutput: () =>
        !closedByUs && context.state === 'running' && scheduled.size > 0 && context.currentTime > 0 && context.currentTime < nextStart,
      getOutputLatencyMs: () => Math.min(500, Math.round((contextOutputLatencySec(context) ?? 0) * 1000)),
      setMuted(value: boolean) {
        const changed = muted !== value
        muted = value
        if (options.skydive && changed) {
          readyTrack.enabled = !value
          resetCapture()
          if (socket?.readyState === WebSocket.OPEN) {
            try { socket.send(JSON.stringify({ type: 'skydive-input', muted })) }
            catch (error) {
              logAudioFallback('desktop microphone state delivery failed', error)
              closeSocketQuietly(socket, 'desktop microphone state failed', 1000)
            }
          }
        }
        if (value) {
          smoothedInput = 0
          lastInputLevelAt = 0
        }
      },
      clearPlayback: () => { clearPlayback() },
      reportPlaybackDrained: (responseId: string) => { reportPlaybackDrained(responseId) },
      reconnectSocket: () => openAudioSocket(peerAbort.signal),
      close: dispose,
    }
  } catch (error) {
    options.preparedCapture?.dispose()
    dispose()
    throw error
  }
}

async function createWorkletCapture(
  context: AudioContext,
  emit: (frame: ArrayBuffer) => void,
  skipAddModule: boolean,
  onReset: (epoch: number) => void,
): Promise<AudioWorkletNode> {
  if (!skipAddModule) await addWorkletModule(context, CAPTURE_WORKLET_SOURCE)
  return createMonoWorkletNode(context, CAPTURE_PROCESSOR, (event: MessageEvent) => {
    if (event.data instanceof ArrayBuffer) emit(event.data)
    else if (typeof event.data === 'number') onReset(event.data)
  })
}

/* oxlint-disable typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
function createScriptProcessorCapture(
  context: AudioContext,
  emit: (frame: ArrayBuffer) => void,
  getEpoch: () => number,
): ScriptProcessorNode {
  const node = context.createScriptProcessor(4096, 1, 1)
  let resampler = new Pcm16CaptureResampler(context.sampleRate, emit)
  let epoch = getEpoch()
  node.onaudioprocess = (event) => {
    if (epoch !== getEpoch()) {
      epoch = getEpoch()
      resampler = new Pcm16CaptureResampler(context.sampleRate, emit)
      return
    }
    resampler.push(event.inputBuffer.getChannelData(0))
  }
  return node
}
/* oxlint-enable typescript/no-deprecated */

function recordPlaybackTrace(
  audioCtx: AudioContext,
  now: number,
  traceSeg: QueuedSegment | undefined,
  analyserRms: number | undefined,
  onPlaybackStart: AliyunPeerOptions['onPlaybackStart'],
): void {
  const trace = traceSeg?.trace
  if (traceSeg === undefined || trace === undefined) return
  const reachedStart = now >= traceSeg.start - 0.005 || (analyserRms !== undefined && analyserRms > 0.0005)
  if (!trace.startLogged && reachedStart && traceSeg.rms > 0.0005) {
    const startedAt = Date.now()
    trace.startLogged = true
    trace.audioStartCtx = traceSeg.start
    const traceCall = shortTraceCallId(trace.callId)
    const elapsedMeta = formatElapsedParts(trace, startedAt).join(' ')
    console.info(
      `[avenlo-voice] trace call=${traceCall} turn=${trace.turn} mode=${trace.mode} `
      + `stage=client_play_start ts=${startedAt} ${elapsedMeta} audioState=${audioCtx.state}`,
    )
    onPlaybackStart?.({
      callId: trace.callId,
      turn: trace.turn,
      audioState: audioCtx.state,
      ...pickDefined({ scheduledAtTs: trace.scheduledAtTs }),
      startedAtTs: startedAt,
    })
  }
  const latencySec = contextOutputLatencySec(audioCtx) ?? 0
  const audibleStart = trace.audioStartCtx ?? traceSeg.start
  const reachedAudibleTime = now >= audibleStart + latencySec - 0.005
  if (!trace.startLogged || trace.audibleLogged || !reachedAudibleTime) return
  const basisDetail = analyserRms !== undefined
    ? (analyserRms > 0.0005 ? `basis=analyser ${formatLatencyMeta(audioCtx)} analyserRms=${analyserRms.toFixed(4)}` : undefined)
    : (traceSeg.rms > 0.0005 ? `basis=audio_clock missing=analyser ${formatLatencyMeta(audioCtx)}` : undefined)
  if (basisDetail === undefined) return
  const audibleAt = Date.now()
  trace.audibleLogged = true
  const traceCall = shortTraceCallId(trace.callId)
  const elapsedMeta = formatElapsedParts(trace, audibleAt).join(' ')
  console.info(
    `[avenlo-voice] trace call=${traceCall} turn=${trace.turn} mode=${trace.mode} `
    + `stage=client_audible ts=${audibleAt} ${elapsedMeta} ${basisDetail} audioState=${audioCtx.state}`,
  )
}

function contextOutputLatencySec(context: AudioContext): number | undefined {
  const value: unknown = Reflect.get(context, 'outputLatency')
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function formatLatencyMeta(context: AudioContext): string {
  const latencySec = contextOutputLatencySec(context)
  return latencySec === undefined
    ? 'outputLatencyMs=unavailable'
    : `outputLatencyMs=${Math.round(latencySec * 1000)}`
}

function formatElapsedParts(trace: PlaybackTraceState, nowTs: number): string[] {
  const sinceTurn = trace.turnStartTs === undefined
    ? 'missing=turn_start_ts'
    : `sinceTurnMs=${Math.max(0, Math.round(nowTs - trace.turnStartTs))}`
  const sinceFirstPcm = trace.firstPcmTs === undefined
    ? 'missing=first_pcm_ts'
    : `sinceFirstPcmMs=${Math.max(0, Math.round(nowTs - trace.firstPcmTs))}`
  return [sinceTurn, sinceFirstPcm]
}
