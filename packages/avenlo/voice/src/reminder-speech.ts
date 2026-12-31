import { createAliyunTts, type TtsOptions } from './aliyun/tts.js'

interface ReminderSpeechOptions {
  resolve(signal: AbortSignal): Promise<{ apiKey: string; baseUrl: string; voice: string; workspaceId?: string; rate?: number }>
  create?: (options: TtsOptions) => ReturnType<typeof createAliyunTts>
}

const MAX_REMINDER_AUDIO_BYTES = 2_400_000
const REMINDER_SYNTH_TIMEOUT_MS = 45_000
const EMPTY_BUFFER = Buffer.alloc(0)

/** 单次提醒合成。调用方负责播放，取消信号同时中止音色状态查询及合成。 */
const SECRET_OUTBOUND_REGEX = new RegExp([
  String.raw`\b(?:gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,}`,
  String.raw`xox[baprs]-[a-z0-9-]{10,}|AIza[0-9a-z_-]{20,}|(?:sk|AKIA)[-_]?[a-z0-9_-]{12,})\b`,
  String.raw`eyJ[a-z0-9_-]{8,}\.eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]+)?`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`,
].join('|'), 'giu')

/** 单次播报文本经脱敏清洗后为空（仅含敏感凭据）时抛出的类型化错误。 */
export class ReminderSensitiveCredentialError extends /* plain-error: domain sentinel */ Error {
  /**
   * 构造敏感凭据阻断错误实例。
   * @param message - 错误说明文案。
   */
  constructor(message = 'Reminder speech blocked sensitive credential') {
    super(message)
    this.name = 'ReminderSensitiveCredentialError'
  }
}

/**
 * 清洗单次播报文本中的潜在密钥形态并归一化空白字符。
 * @param raw - 原始待播报文本。
 * @returns 脱敏且非空的播报文本；全部被过滤时抛出错误。
 */
export function scrubReminderSecrets(raw: string): string {
  const scrubbed = raw.normalize('NFKC').replace(SECRET_OUTBOUND_REGEX, ' ').replace(/\s+/gu, ' ').trim()
  if (!scrubbed) throw new ReminderSensitiveCredentialError()
  return scrubbed
}

/**
 * 剥离 Markdown 标记、代码块、裸链接 URL 与 Emoji 图形符号，避免 TTS 朗读出星号或网址字符。
 * 必须在 {@link scrubReminderSecrets} 脱敏之后调用。
 * @param scrubbed - 已脱敏的播报文本。
 * @returns 适合自然朗读的纯文本；若原句仅含符号/链接则回退原脱敏文本避免误判空句。
 */
export function cleanSpokenBroadcastText(scrubbed: string): string {
  const cleaned = scrubbed
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`\n]+)`/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]*\)/giu, '$1')
    .replace(/\bhttps?:\/\/[^\s<>()"'）】，。！？；：]+/giu, ' ')
    .replace(/(^|\s)#{1,6}\s+/gu, '$1')
    .replace(/(^|\s)>\s+/gu, '$1')
    .replace(/(\*\*|__|~~|\*)/gu, '')
    .replace(/[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > 0 ? cleaned : scrubbed
}

function validateAndScrubReminderText(text: string, signal: AbortSignal): string {
  signal.throwIfAborted()
  if (!text.trim() || text.length > 500) throw new Error('Invalid reminder text')
  return cleanSpokenBroadcastText(scrubReminderSecrets(text))
}

/**
 * 创建单次提醒语音合成器，同时支持一次性完整缓冲返回与边收边播流式输出。
 * @param options - 解析推理配置与构造底层 TTS 会话的回调。
 * @returns 含 `synthesize` 与 `synthesizeStream` 的合成器实例。
 */
export function createReminderSpeech(options: ReminderSpeechOptions) {
  return {
    async synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
      const speakText = validateAndScrubReminderText(text, signal)
      const config = await options.resolve(signal)
      signal.throwIfAborted()
      if (!config.apiKey || !config.voice) throw new Error('TTS configuration is incomplete')
      return new Promise<Buffer>((resolve, reject) => {
        let active = true
        let length = 0
        const chunks: Buffer[] = []
        let task: ReturnType<typeof createAliyunTts> | undefined
        const timer = setTimeout(() => { fail(new Error('Reminder speech timed out')) }, REMINDER_SYNTH_TIMEOUT_MS)
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
        const fail = (error: Error) => {
          if (!active) return
          active = false
          cleanup()
          if (task) void task.close().catch(() => { console.warn('[avenlo-voice] reminder synthesis close remains unconfirmed') })
          reject(error)
        }
        const abort = () => { fail(new Error('Reminder speech cancelled')) }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { abort(); return }
        try {
          task = (options.create ?? createAliyunTts)({
            ...config,
            onReady: () => {
              try {
                task?.speak(speakText)
                task?.finish()
              } catch (error) {
                fail(error instanceof Error ? error : new Error('TTS failed'))
              }
            },
            onAudio: (chunk) => {
              if (!active) return
              length += chunk.length
              if (length > MAX_REMINDER_AUDIO_BYTES) {
                fail(new Error('Reminder audio too large'))
                return
              }
              chunks.push(Buffer.from(chunk))
            },
            onFinished: () => {
              if (!active) return
              if (!length || length % 2) {
                fail(new Error('Reminder audio is empty or invalid'))
                return
              }
              active = false
              cleanup()
              resolve(Buffer.concat(chunks))
            },
            onError: fail,
          })
        } catch (error) {
          fail(error instanceof Error ? error : new Error('TTS failed'))
        }
      })
    },
    async *synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Buffer> {
      const speakText = validateAndScrubReminderText(text, signal)
      const config = await options.resolve(signal)
      signal.throwIfAborted()
      if (!config.apiKey || !config.voice) throw new Error('TTS configuration is incomplete')

      const queue: (Buffer | undefined)[] = []
      let queueHead = 0
      const state: {
        wakeConsumer: (() => void) | undefined
        finished: boolean
        failure: Error | undefined
        active: boolean
        totalBytes: number
        carry: Buffer
        task: ReturnType<typeof createAliyunTts> | undefined
      } = {
        wakeConsumer: undefined,
        finished: false,
        failure: undefined,
        active: true,
        totalBytes: 0,
        carry: EMPTY_BUFFER,
        task: undefined,
      }

      const wake = (): void => {
        const resolve = state.wakeConsumer
        state.wakeConsumer = undefined
        resolve?.()
      }
      const timer = setTimeout(() => { fail(new Error('Reminder speech timed out')) }, REMINDER_SYNTH_TIMEOUT_MS)
      const cleanup = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
      }
      const fail = (error: Error): void => {
        if (!state.active) return
        state.active = false
        cleanup()
        state.failure = error
        if (state.task) void state.task.close().catch(() => { console.warn('[avenlo-voice] reminder synthesis close remains unconfirmed') })
        wake()
      }
      const abort = (): void => { fail(new Error('Reminder speech cancelled')) }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) {
        abort()
      } else {
        try {
          state.task = (options.create ?? createAliyunTts)({
            ...config,
            onReady: () => {
              try {
                state.task?.speak(speakText)
                state.task?.finish()
              } catch (error) {
                fail(error instanceof Error ? error : new Error('TTS failed'))
              }
            },
            onAudio: (rawChunk) => {
              if (!state.active || rawChunk.length === 0) return
              state.totalBytes += rawChunk.length
              if (state.totalBytes > MAX_REMINDER_AUDIO_BYTES) {
                fail(new Error('Reminder audio too large'))
                return
              }
              if (state.carry.length === 0) {
                if ((rawChunk.length & 1) === 0) {
                  queue.push(rawChunk)
                  wake()
                  return
                }
                const evenLength = rawChunk.length - 1
                if (evenLength > 0) {
                  queue.push(rawChunk.subarray(0, evenLength))
                  wake()
                }
                state.carry = rawChunk.subarray(evenLength)
                return
              }
              const combined = Buffer.concat([state.carry, rawChunk])
              const evenLength = combined.length - (combined.length & 1)
              if (evenLength > 0) {
                queue.push(evenLength === combined.length ? combined : combined.subarray(0, evenLength))
                wake()
              }
              state.carry = evenLength < combined.length ? combined.subarray(evenLength) : EMPTY_BUFFER
            },
            onFinished: () => {
              if (!state.active) return
              if (state.totalBytes === 0 || state.carry.length !== 0 || state.totalBytes % 2 !== 0) {
                fail(new Error('Reminder audio is empty or invalid'))
                return
              }
              state.active = false
              cleanup()
              state.finished = true
              wake()
            },
            onError: fail,
          })
        } catch (error) {
          fail(error instanceof Error ? error : new Error('TTS failed'))
        }
      }

      try {
        while (true) {
          if (queueHead < queue.length) {
            const nextChunk = queue[queueHead]
            queue[queueHead] = undefined
            queueHead += 1
            if (queueHead === queue.length) {
              queue.length = 0
              queueHead = 0
            } else if (queueHead >= 32 && queueHead * 2 >= queue.length) {
              queue.splice(0, queueHead)
              queueHead = 0
            }
            if (nextChunk !== undefined) yield nextChunk
            continue
          }
          if (state.failure !== undefined) throw state.failure
          if (state.finished) break
          await new Promise<void>((resolve) => { state.wakeConsumer = resolve })
        }
      } finally {
        cleanup()
        if (state.active) {
          state.active = false
          if (state.task) void state.task.close().catch(() => { console.warn('[avenlo-voice] reminder synthesis close remains unconfirmed') })
        }
      }
    },
  }
}
