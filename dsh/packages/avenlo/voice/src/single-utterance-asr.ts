/**
 * Single-utterance ASR transcription service (`avenloVoiceAsr`) extracted from `index.ts`.
 * Reuses configured Aliyun or OpenAI-compatible ASR endpoints without opening a live call.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createAliyunAsr } from './aliyun/asr.js'
import { LiveVoiceError } from './failure.js'
import { transcribeOpenAiCompatible } from './provider/openai-compatible.js'
import {
  aliyunConfigError,
  openAiCompatibleConfigError,
  readStoredProviderConfig,
  resolveAliyunConfigFor,
  resolveOpenAiCompatibleConfigFor,
} from './settings.js'

const MAX_SINGLE_UTTERANCE_ASR_BYTES = 1_920_000
const SINGLE_UTTERANCE_CHUNK_BYTES = 6_400

const ALIYUN_ASR_ERROR_BY_CODE: Readonly<Record<string, string>> = {
  API_KEY_REQUIRED: '请先在「设置 → 语音通话」配置阿里云百炼 API Key 后再使用语音回复哦~',
  API_KEY_INVALID: '阿里云百炼 API Key 无效或无权限，请检查「设置 → 语音通话」中的 Key 与地域配置。',
  INVALID_BASE_URL: '阿里云百炼服务地址配置无效，请检查「设置 → 语音通话」接口地址设置。',
  REGION_MISMATCH: '阿里云百炼工作空间与当前地域不匹配或未填写，请检查「设置 → 语音通话」配置。',
  WORKSPACE_ID_REQUIRED: '阿里云百炼工作空间与当前地域不匹配或未填写，请检查「设置 → 语音通话」配置。',
}

const OPENAI_ASR_ERROR_BY_CODE: Readonly<Record<string, string>> = {
  API_KEY_REQUIRED: '远端 OpenAI 兼容语音服务需要配置 API Key，请在「设置 → 语音通话」填写后重试~',
  API_KEY_INVALID: 'OpenAI 兼容语音服务 API Key 无效或无权限，请检查「设置 → 语音通话」中的密钥配置。',
  INVALID_BASE_URL: 'OpenAI 兼容语音服务地址无效，请填写 https:// 地址或本机 http://127.0.0.1 / localhost 地址。',
}

function formatAsrError(error: unknown, isOpenAi: boolean): Error {
  const codeTable = isOpenAi ? OPENAI_ASR_ERROR_BY_CODE : ALIYUN_ASR_ERROR_BY_CODE
  if (error instanceof LiveVoiceError) {
    const mapped = error.code !== undefined ? codeTable[error.code] : undefined
    if (mapped !== undefined) return new Error(mapped)
    const errorMsg = (zh: string, openai: string): Error => new Error(isOpenAi ? openai : zh)
    if (error.kind === 'quota' || error.status === 429 || error.upstreamStatus === 429) {
      return errorMsg('阿里云语音识别配额或请求频率已达上限，请稍后再试~', 'OpenAI 兼容语音识别请求频率已达上限，请稍后再试~')
    }
    if (error.kind === 'network') {
      return errorMsg('语音识别网络连接异常，请检查网络或代理设置后重试~',
        '无法连接到 OpenAI 兼容语音识别服务，请确认本机服务已启动或网络正常后重试~')
    }
    return errorMsg('语音识别服务暂时不可用，请稍后重试~', 'OpenAI 兼容语音识别服务暂时不可用，请稍后重试~')
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError' || (!isOpenAi && /语音识别(?:超时|已取消)/.test(error.message))) {
      return error
    }
    if (!isOpenAi) {
      if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network/i.test(error.message)) {
        return new Error('语音识别网络连接异常，请检查网络或代理设置后重试~')
      }
      if (/429|quota|rate limit|too many requests/i.test(error.message)) {
        return new Error('阿里云语音识别配额或请求频率已达上限，请稍后再试~')
      }
      return error
    }
  }
  return isOpenAi ? new Error('OpenAI 兼容语音识别服务暂时不可用，请稍后重试~') : new Error(String(error))
}

/**
 * Create the host `avenloVoiceAsr` service implementation for single-utterance PCM16 transcription.
 * @param ctx - Plugin Cordis context.
 */
export function createSingleUtteranceAsrService(ctx: Context): {
  transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string>
} {
  return {
    async transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted()
      if (!Buffer.isBuffer(pcm16) || pcm16.length === 0 || pcm16.length % 2 !== 0 || pcm16.length > MAX_SINGLE_UTTERANCE_ASR_BYTES) {
        throw new Error('voice: invalid single-utterance PCM16 audio')
      }
      const stored = await readStoredProviderConfig()
      if (stored.provider === 'openai-compatible') {
        const openaiConfig = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
        const issue = openAiCompatibleConfigError(openaiConfig)
        if (issue !== undefined) throw formatAsrError(issue, true)
        try { return await transcribeOpenAiCompatible(openaiConfig, pcm16, signal) }
        catch (error) { throw formatAsrError(error, true) }
      }
      const config = await resolveAliyunConfigFor(ctx, process.env, stored)
      const issue = aliyunConfigError(config, 'asr-tts')
      if (issue !== undefined) throw formatAsrError(issue, false)
      const inferenceBaseUrl = config.inferenceBaseUrl ?? config.baseUrl
      const segments: string[] = []
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timeout = setTimeout(() => { finishError(new Error('语音识别超时，请再试一次~')) }, 20_000)
        const onAbort = () => { finishError(signal.reason instanceof Error ? signal.reason : new Error('语音识别已取消')) }
        let asr: ReturnType<typeof createAliyunAsr> | undefined
        const cleanup = () => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', onAbort)
          void asr?.close().catch((error: unknown) => { ctx.logger.debug('[avenlo-voice] live ASR close cleanup skipped: %s', error) })
        }
        const settleWith = (fn: () => void) => { if (settled) return; settled = true; cleanup(); fn() }
        const finishError = (error: unknown) => { settleWith(() => { reject(formatAsrError(error, false)) }) }
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          asr = createAliyunAsr({
            apiKey: config.apiKey,
            baseUrl: inferenceBaseUrl,
            ...(config.workspaceId === undefined ? {} : { workspaceId: config.workspaceId }),
            onReady: () => {
              if (settled || asr === undefined) return
              try {
                for (let offset = 0; offset < pcm16.length; offset += SINGLE_UTTERANCE_CHUNK_BYTES) {
                  asr.appendPcm(pcm16.subarray(offset, Math.min(offset + SINGLE_UTTERANCE_CHUNK_BYTES, pcm16.length)))
                }
                asr.finish()
              } catch (sendError) { finishError(sendError instanceof Error ? sendError : new Error(String(sendError))) }
            },
            onFinal: (text) => { const trimmed = text.trim(); if (trimmed.length > 0) segments.push(trimmed) },
            onFinished: () => { settleWith(resolve) },
            onError: finishError,
          })
        } catch (initError) { finishError(initError instanceof Error ? initError : new Error(String(initError))) }
      })
      return segments.join(' ').trim()
    },
  }
}
