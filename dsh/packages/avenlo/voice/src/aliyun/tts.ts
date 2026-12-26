import { aliyunProviderFailure, aliyunSocketFailure } from '../failure.js'
import { randomUUID } from 'node:crypto'
import { command, createSocket, parseEvent, trackClose, type SocketOptions } from './asr.js'
import { ALIYUN_TTS_VOICE_MODEL } from './voices.js'
export interface TtsOptions extends SocketOptions {
  voice: string
  /** Optional CosyVoice playback speed multiplier in `[0.5, 2.0]` (default `1.0`). */
  rate?: number | undefined
  onAudio: (data: Buffer) => void
}
/** 合成独立任务，输出 24 kHz 单声道 PCM；voice 须属于 cosyvoice-v3-flash。 */
export function createAliyunTts(options: TtsOptions) {
  const socket = createSocket(options)
  const closeSocket = trackClose(socket)
  const id = randomUUID()
  const state: { active: boolean } = { active: true }
  let ready = false
  let finishing = false
  const pending: string[] = []
  let length = 0
  let timer = setTimeout(() => { fail(new Error('Aliyun TTS startup timed out')) }, 10000)
  const fail = (error: Error) => {
    if (!state.active) return
    state.active = false
    clearTimeout(timer)
    void closeSocket()
    options.onError(error)
  }
  const sendText = (text: string): boolean => {
    try {
      socket.send(command(id, 'continue-task', { input: { text } }))
      return true
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Aliyun TTS send failed', { cause: error }))
      return false
    }
  }
  const sendFinish = (): boolean => {
    clearTimeout(timer)
    timer = setTimeout(() => { fail(new Error('Aliyun TTS finish timed out')) }, 30000)
    try {
      socket.send(command(id, 'finish-task', { input: {} }))
      return true
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Aliyun TTS finish failed', { cause: error }))
      return false
    }
  }
  socket.on('open', () => {
    if (!state.active) return
    try {
      const rate = typeof options.rate === 'number' && Number.isFinite(options.rate)
        ? Math.min(2, Math.max(0.5, Math.round(options.rate * 100) / 100))
        : undefined
      socket.send(command(id, 'run-task', {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: ALIYUN_TTS_VOICE_MODEL,
        parameters: {
          text_type: 'PlainText',
          voice: options.voice,
          format: 'pcm',
          sample_rate: 24000,
          ...(rate === undefined ? {} : { rate }),
        },
        input: {},
      }))
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Aliyun TTS start failed', { cause: error }))
    }
  })
  socket.on('message', (data, binary) => {
    if (!state.active) return
    if (binary) {
      if (ready) options.onAudio(Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]))
      return
    }
    try {
      const event = parseEvent(data); if (event.header?.task_id !== id) return
      if (event.header.event === 'task-started' && !ready) {
        ready = true
        clearTimeout(timer)
        let ok = true
        for (const text of pending) {
          if (!sendText(text)) {
            ok = false
            break
          }
        }
        pending.length = 0
        if (ok && finishing) ok = sendFinish()
        if (ok) options.onReady?.()
      }
      if (event.header.event === 'task-failed') fail(aliyunProviderFailure(event.header.error_code, undefined, 'Aliyun TTS task failed'))
      if (event.header.event === 'task-finished') { state.active = false; clearTimeout(timer); void closeSocket(); options.onFinished?.() }
    } catch { fail(new Error('Invalid Aliyun TTS event')) }
  })
  socket.on('error', (error) => { fail(aliyunSocketFailure(error, 'Aliyun TTS connection failed')) })
  socket.on('close', () => { if (state.active) { state.active = false; clearTimeout(timer); options.onError(new Error('Aliyun TTS connection closed before completion')) } })
  return {
    speak(text: string) { if (!state.active || finishing) throw new Error('TTS is not accepting text'); if (text.length > 20000 || length + text.length > 200000) throw new Error('TTS text limit exceeded'); length += text.length; if (ready) sendText(text); else pending.push(text) },
    finish() { if (!state.active || finishing) throw new Error('TTS is not accepting finish'); finishing = true; if (ready) sendFinish() },
    close() { state.active = false; clearTimeout(timer); return closeSocket() },
  }
}
