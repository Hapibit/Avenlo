import { MicrophoneAccessError } from './microphone-error.js'

/**
 * 请求浏览器麦克风音频流，在超时或取消时确保停止已采集的音轨。
 * @param signal - 可选的取消信号。
 * @returns 单声道语音 `MediaStream`。
 */
export async function captureMicrophone(signal?: AbortSignal): Promise<MediaStream> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (result: { stream: MediaStream } | { error: Error }): void => {
      if (settled) {
        if ('stream' in result) result.stream.getTracks().forEach((track) => { track.stop() })
        return
      }
      settled = true
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if ('stream' in result) resolve(result.stream)
      else reject(result.error)
    }
    const onAbort = (): void => { finish({ error: new Error('Live voice start was cancelled') }) }
    const timer = window.setTimeout(() => {
      finish({ error: new Error('Microphone permission timed out') })
    }, 15_000)
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: { ideal: 48_000 },
      },
    })
      .then((stream) => { finish({ stream }) })
      .catch((error: unknown) => {
        const name = error instanceof DOMException ? error.name : ''
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          finish({ error: new MicrophoneAccessError() })
          return
        }
        finish({ error: error instanceof Error ? error : new Error(String(error)) })
      })
  })
}
