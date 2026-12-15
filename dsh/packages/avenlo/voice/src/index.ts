import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-plugin-state'
import {
  ALIYUN_TTS_SYSTEM_VOICES,
  ALIYUN_TTS_VOICE_MODEL,
  queryAliyunTtsVoiceCached,
} from './aliyun/voices.js'
import { resolveTtsVoiceInRegion } from './aliyun/voices-catalog.js'
import { aliyunEndpointRegion } from './aliyun/config.js'
import {
  disposeBuiltinWhaleWarmupTimers,
  resolveBuiltinWhaleOmniVoiceForDial,
  resolveBuiltinWhaleTtsVoiceForPlayback,
} from './builtin-whale.js'
import { AliyunSessionVoiceProvider, type AliyunSessionVoiceProviderOptions } from './provider/aliyun-asr-tts.js'
import {
  OpenAiCompatibleSessionVoiceProvider,
  synthesizeOpenAiCompatibleSpeech,
  transcribeOpenAiCompatible,
} from './provider/openai-compatible.js'
import type { VoiceProvider } from './provider/types.js'
import { AliyunVoiceProvider } from './aliyun/client.js'
import { createAliyunAsr } from './aliyun/asr.js'
import { executeLiveCommand, LIVE_COMMAND_DESCRIPTION } from './command.js'
import { isCompanionSilent, renderCompanionContext, renderMemoryContext, renderRecentConversationContext } from './companion-context.js'
import { LiveCallRegistry } from './controller.js'
import { BOOT_MARKER, PLUGIN_NAME } from './ids.js'
import { DEFAULT_LIVE_TRANSPORT } from './kinds.js'
import { LiveVoiceError, voiceConnectionError } from './failure.js'
import { renderLiveInstructions } from './prompts.js'
import { registerLiveVoiceRoutes } from './routes.js'
import {
  DEFAULT_SPEECH_RATE,
  openAiCompatibleConfigError,
  readStoredProviderConfig,
  resolveAliyunConfigFor,
  resolveOpenAiCompatibleConfigFor,
  aliyunConfigError,
  resolveAliyunKeyState,
} from './settings.js'
import { DEFAULT_LIVE_VOICE, isLiveVoice, resolveLiveVoice } from './voices.js'
import { createBroadcastAudioCache, type BroadcastCacheInput } from './broadcast-cache.js'
import {
  EDGE_WHALE_VOICE_ID,
  isEdgeWhaleTtsEnabled,
  synthesizeEdgeWhaleSpeech,
  synthesizeEdgeWhaleSpeechStream,
} from './edge-whale-tts.js'
import { disposeWindowsLocalSpeechHost, synthesizeWindowsLocalSpeech } from './local-sapi-tts.js'
import { cleanSpokenBroadcastText, createReminderSpeech, scrubReminderSecrets } from './reminder-speech.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 单次提醒与桌宠短句 TTS 合成服务。 */
    avenloReminderSpeech: {
      /**
       * 将提醒文本合成为 24 kHz 单声道 PCM 音频字节。
       * @param text - 待播报的提醒短句。
       * @param signal - 调用方取消信号。
       * @returns 合成完成的 PCM16 字节缓冲。
       */
      synthesize(text: string, signal: AbortSignal): Promise<Buffer>
      /**
       * 按流式块增量输出 24 kHz 单声道 PCM16 音频字节，收到首块即可起播。
       * @param text - 待播报的提醒短句。
       * @param signal - 调用方取消信号。
       * @returns 逐块产出的偶数长度 PCM16 字节序列。
       */
      synthesizeStream?(text: string, signal: AbortSignal): AsyncIterable<Buffer>
    }
    /** Host 侧只读实时语音通话存在状态与本轮真 ASR 定稿核验服务。 */
    avenloVoicePresence: {
      /**
       * 查询当前是否存在活跃实时通话。
       * @param sessionId - 可选根会话标识；省略时检查任意会话。
       * @returns 存在匹配活跃通话时返回 `true`。
       */
      hasActiveCall(sessionId?: string): boolean
      /**
       * 查询当前活跃实时通话数量。
       * @returns 活跃通话总数。
       */
      activeCallCount(): number
      /**
       * 核验指定会话与委托消息 ID 是否绑定了同轮真实未改写的阿里云 ASR `final` 定稿原文（纯内存零落盘，挂断后按有界容量与 24h TTL 保留至会话销毁或插件卸载）。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的委托消息标识。
       * @returns 核实通过时返回非空真 ASR 原文；未核实或已过期/已清理时返回 `undefined`。
       */
      verifiedAsrTextForMessage?(sessionId: string, messageId: string): string | undefined
    }
    /** 桌宠轻量单句语音转写服务（复用阿里云流式 ASR，不启动实时通话与会话）。 */
    avenloVoiceAsr: {
      /**
       * 将 16 kHz 单声道 PCM16 音频字节转写为纯文本。
       * @param pcm16 - 16 kHz 单声道 PCM16 音频数据（1..60s）。
       * @param signal - 调用方取消信号。
       * @returns 识别出的文本（静音或未检测到人声时返回空串）。
       */
      transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string>
    }
  }
  interface Events {
    /**
     * 全局紧急静默姿态变更通知。
     * @mode emit
     * @param silent - 为 `true` 时立即切断活跃实时通话并中止在途提醒播报。
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * 搭子显式免打扰静默开关变更通知。
     * @mode emit
     * @param silent - 为 `true` 时立即中止在途提醒播报并静默排空中的活跃通话音频。
     */
    'avenlo/silent-changed'(silent: boolean): void
    /**
     * 记忆库更正、遗忘或撤销通知，用于刷新活跃 Omni 实时通话的指令上下文。
     * @mode emit
     * @param detail - 变更类型摘要。
     */
    'avenlo/memory-changed'(detail: { readonly kind: string }): void
    /**
     * 记忆库新增、演化或结算完成通知，用于刷新活跃 Omni 实时通话的指令上下文。
     * @mode emit
     * @param detail - 变更类型摘要。
     */
    'avenlo/memory-updated'(detail: { readonly kind: string }): void
    /**
     * 搭子人设、心情、生理、成长、教学偏好或学习探索变更通知，用于刷新活跃 Omni 实时通话的指令上下文。
     * @mode emit
     * @param detail - 变更类型摘要（如 `persona`、`mood`、`vitals`、`growth`、`teaching-style`、`learning`）。
     */
    'avenlo/companion-updated'(detail: { readonly kind: string }): void
    /**
     * 搭子生活日程或睡前日记生成完成通知，用于刷新活跃 Omni 实时通话的指令上下文。
     * @mode emit
     * @param info - 变更的根会话标识与产物类型。
     */
    'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
  }
}

export const name = PLUGIN_NAME
export const inject = ['agents', 'commands', 'sessions']

const DEFAULT_TURN_SETTLE_MS = 300
const DEFAULT_TURN_CONTINUATION_MS = 3_000

/** 实时语音插件部署配置。 */
export interface Config {
  /** 是否启用实时语音插件。 */
  readonly enabled?: boolean
  /** 默认实时语音音色标识。 */
  readonly voice?: string
  /** 发言定稿前的短静默窗口，毫秒。 */
  readonly turnSettleMs?: number
  /** 已听到继续说话但没有收到下一段转写时的等待上限，毫秒。 */
  readonly turnContinuationMs?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  voice: z.string().default(DEFAULT_LIVE_VOICE),
  turnSettleMs: z.natural().max(1_000).default(DEFAULT_TURN_SETTLE_MS),
  turnContinuationMs: z.natural().min(1_000).max(15_000).default(DEFAULT_TURN_CONTINUATION_MS),
})

/**
 * 注册 Avenlo 阿里云实时语音服务、会话级语音状态投影与路由控制面。
 * @param ctx - 插件运行时 Cordis 上下文。
 * @param config - 插件启用与默认音色配置。
 */
export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) {
    ctx.logger.info('[avenlo-voice] disabled')
    return
  }

  let disposed = false
  let keyMigrationTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    keyMigrationTimer = undefined
    if (disposed) return
    void resolveAliyunKeyState(ctx).then((keyState) => {
      if (!disposed && keyState.migrationWarning !== undefined) {
        ctx.logger.warn('[avenlo-voice] %s', keyState.migrationWarning)
      }
    }).catch(() => {
      if (!disposed) ctx.logger.warn('[avenlo-voice] voice key migration check failed')
    })
  }, 500)
  keyMigrationTimer.unref()
  ctx.effect(() => () => {
    disposed = true
    if (keyMigrationTimer !== undefined) {
      clearTimeout(keyMigrationTimer)
      keyMigrationTimer = undefined
    }
  }, 'avenlo-voice: key migration timer')

  let omniInstance: AliyunVoiceProvider | undefined
  const getOmni = (): AliyunVoiceProvider => {
    if (omniInstance === undefined) {
      omniInstance = new AliyunVoiceProvider(async () => {
        const resolved = await resolveAliyunConfigFor(ctx)
        const issue = aliyunConfigError(resolved, 'omni')
        if (issue !== undefined) throw issue
        return resolved
      }, { transcriptionOnly: false })
    }
    return omniInstance
  }
  const activeReminderAborts = new Set<AbortController>()
  const abortActiveReminders = (): void => {
    for (const controller of [...activeReminderAborts]) {
      activeReminderAborts.delete(controller)
      controller.abort(new Error('Reminder speech cancelled'))
    }
  }
  const FAILED_CUSTOM_VOICE_TTL_MS = 5 * 60_000
  const CACHE_STREAM_CHUNK_BYTES = 32_768
  const failedCustomVoices = new Map<string, number>()
  let broadcastCacheInstance: ReturnType<typeof createBroadcastAudioCache> | undefined
  const getBroadcastCache = (): ReturnType<typeof createBroadcastAudioCache> => {
    if (broadcastCacheInstance === undefined) {
      broadcastCacheInstance = createBroadcastAudioCache()
    }
    return broadcastCacheInstance
  }
  const pendingCacheWrites = new Set<Promise<void>>()
  const enqueueCacheWrite = (input: BroadcastCacheInput, pcm: Buffer): void => {
    const writePromise = getBroadcastCache().write(input, pcm).finally(() => {
      pendingCacheWrites.delete(writePromise)
    })
    pendingCacheWrites.add(writePromise)
  }
  const isCustomVoiceRecentlyFailed = (key: string): boolean => {
    const expiresAt = failedCustomVoices.get(key)
    if (expiresAt === undefined) return false
    if (expiresAt > Date.now()) return true
    failedCustomVoices.delete(key)
    return false
  }
  const markCustomVoiceFailed = (key: string): void => {
    if (failedCustomVoices.size >= 32) {
      const oldest = failedCustomVoices.keys().next().value
      if (oldest !== undefined) failedCustomVoices.delete(oldest)
    }
    failedCustomVoices.set(key, Date.now() + FAILED_CUSTOM_VOICE_TTL_MS)
  }
  const readReminderPlan = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
    const stored = await readStoredProviderConfig()
    const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
    const issue = aliyunConfigError(resolved, 'asr-tts')
    signal.throwIfAborted()
    if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
    if (issue !== undefined && issue.code !== 'API_KEY_REQUIRED') throw issue
    return { stored, resolved, issue }
  }
  const prepareAliyunBroadcastTarget = async (
    speakText: string,
    resolved: Awaited<ReturnType<typeof resolveAliyunConfigFor>>,
    stored: Awaited<ReturnType<typeof readStoredProviderConfig>>,
    signal: AbortSignal,
  ) => {
    const baseUrl = resolved.inferenceBaseUrl ?? resolved.baseUrl
    const region = resolved.region ?? aliyunEndpointRegion(baseUrl) ?? 'beijing'
    const systemVoice = resolveTtsVoiceInRegion(resolved.region)
    const builtinWhaleVoice = stored.ttsVoiceId === undefined
      ? await resolveBuiltinWhaleTtsVoiceForPlayback(resolved, stored, signal)
      : undefined
    signal.throwIfAborted()
    if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
    const configuredVoice = builtinWhaleVoice ?? resolveTtsVoiceInRegion(resolved.region, stored.ttsVoiceId)
    const isCustom = !ALIYUN_TTS_SYSTEM_VOICES.some(item => item === configuredVoice)
    const failureKey = isCustom ? `${region}|${resolved.workspaceId ?? ''}|${configuredVoice}` : undefined
    const skippedCustom = failureKey !== undefined && isCustomVoiceRecentlyFailed(failureKey)
    const effectiveVoice = skippedCustom ? systemVoice : configuredVoice
    const useCustom = isCustom && !skippedCustom
    ctx.logger.debug(
      '[avenlo-voice] resolved broadcast TTS target region=%s custom=%s voice=%s',
      region,
      useCustom,
      effectiveVoice,
    )
    const target = {
      resolved,
      baseUrl,
      region,
      systemVoice,
      failureKey,
      useCustom,
      effectiveVoice,
    }
    const speechRate = stored.speechRate ?? DEFAULT_SPEECH_RATE
    const cacheInput: BroadcastCacheInput = {
      baseUrl: target.baseUrl,
      region: target.region,
      workspaceId: target.useCustom ? target.resolved.workspaceId : undefined,
      voice: target.effectiveVoice,
      apiKey: target.resolved.apiKey,
      speakText,
      speechRate,
    }
    const systemCacheInput: BroadcastCacheInput = {
      baseUrl: target.baseUrl,
      region: target.region,
      workspaceId: undefined,
      voice: target.systemVoice,
      apiKey: target.resolved.apiKey,
      speakText,
      speechRate,
    }
    return { target, cacheInput, systemCacheInput }
  }
  const synthesizeTargetSpeech = (target: {
    readonly baseUrl: string
    readonly apiKey: string
    readonly voice: string
    readonly workspaceId?: string
    readonly rate?: number
  }) => createReminderSpeech({ resolve: () => Promise.resolve(target) })
  const canFallbackRuntimeErrorToLocalSapi = (signal: AbortSignal): boolean =>
    process.platform === 'win32'
    && !signal.aborted
    && !isCompanionSilent(ctx)
  const buildEdgeWhaleCacheInput = (speakText: string, speechRate: number): BroadcastCacheInput => ({
    baseUrl: 'edge://ms-tts',
    region: 'global',
    workspaceId: undefined,
    voice: EDGE_WHALE_VOICE_ID,
    apiKey: 'edge-free',
    speakText,
    speechRate,
  })
  const synthesizeEdgeWhaleWithCache = async (speakText: string, speechRate: number, signal: AbortSignal): Promise<Buffer> => {
    const edgeCacheInput = buildEdgeWhaleCacheInput(speakText, speechRate)
    const cached = await getBroadcastCache().read(edgeCacheInput, signal)
    if (cached !== undefined) return cached
    ctx.logger.debug('[avenlo-voice] synthesizing broadcast with free Edge Whale Girl (%s rate=%s)', EDGE_WHALE_VOICE_ID, speechRate)
    const pcm = await synthesizeEdgeWhaleSpeech(speakText, signal, { speechRate })
    if (!signal.aborted && !isCompanionSilent(ctx)) {
      enqueueCacheWrite(edgeCacheInput, pcm)
    }
    return pcm
  }
  const streamEdgeWhaleWithCache = async function* (
    speakText: string,
    speechRate: number,
    signal: AbortSignal,
    state: { emitted: boolean },
  ): AsyncIterable<Buffer> {
    const edgeCacheInput = buildEdgeWhaleCacheInput(speakText, speechRate)
    const cached = await getBroadcastCache().read(edgeCacheInput, signal)
    if (cached !== undefined && cached.length > 0) {
      for (let offset = 0; offset < cached.length; offset += CACHE_STREAM_CHUNK_BYTES) {
        signal.throwIfAborted()
        if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
        state.emitted = true
        yield cached.subarray(offset, Math.min(offset + CACHE_STREAM_CHUNK_BYTES, cached.length))
      }
      return
    }
    ctx.logger.debug('[avenlo-voice] streaming broadcast with free Edge Whale Girl (%s rate=%s)', EDGE_WHALE_VOICE_ID, speechRate)
    const collected: Buffer[] = []
    for await (const chunk of synthesizeEdgeWhaleSpeechStream(speakText, signal, { speechRate })) {
      signal.throwIfAborted()
      if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
      if (chunk.length === 0) continue
      state.emitted = true
      collected.push(chunk)
      yield chunk
    }
    if (collected.length === 0) {
      throw new Error('Edge Whale Girl TTS stream yielded zero audio chunks')
    }
    if (!signal.aborted && !isCompanionSilent(ctx)) {
      enqueueCacheWrite(edgeCacheInput, Buffer.concat(collected))
    }
  }
  const synthesizeLocalBroadcastWithCache = async (speakText: string, speechRate: number, signal: AbortSignal): Promise<Buffer> => {
    ctx.logger.debug('[avenlo-voice] using local Windows SAPI TTS fallback for broadcast')
    const localCacheInput: BroadcastCacheInput = {
      baseUrl: 'local://win32-sapi',
      region: 'beijing',
      workspaceId: undefined,
      voice: 'win32-sapi-default',
      apiKey: 'local-sapi',
      speakText,
      speechRate,
    }
    const cached = await getBroadcastCache().read(localCacheInput, signal)
    if (cached !== undefined) return cached
    const pcm = await synthesizeWindowsLocalSpeech(speakText, signal, { speechRate })
    if (!signal.aborted && !isCompanionSilent(ctx)) {
      enqueueCacheWrite(localCacheInput, pcm)
    }
    return pcm
  }
  const isSignalAborted = (signal: AbortSignal): boolean => signal.aborted
  const yieldBufferedPcm = function* (pcm: Buffer, signal: AbortSignal): Iterable<Buffer> {
    for (let offset = 0; offset < pcm.length; offset += CACHE_STREAM_CHUNK_BYTES) {
      signal.throwIfAborted()
      if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
      yield pcm.subarray(offset, Math.min(offset + CACHE_STREAM_CHUNK_BYTES, pcm.length))
    }
  }
  ctx.provide('avenloReminderSpeech', {
    async synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
      signal.throwIfAborted()
      if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
      if (!text.trim() || text.length > 500) throw new Error('Invalid reminder text')
      const speakText = scrubReminderSecrets(text)
      const reminderAbort = new AbortController()
      activeReminderAborts.add(reminderAbort)
      const combinedSignal = AbortSignal.any([signal, reminderAbort.signal])
      try {
        const storedForProvider = await readStoredProviderConfig()
        if (storedForProvider.provider === 'openai-compatible') {
          combinedSignal.throwIfAborted()
          if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
          const speechRate = storedForProvider.speechRate ?? DEFAULT_SPEECH_RATE
          const cleanedSpeakText = cleanSpokenBroadcastText(speakText)
          const edgeEnabled = isEdgeWhaleTtsEnabled()
          const openaiConfig = await resolveOpenAiCompatibleConfigFor(ctx, process.env, storedForProvider)
          const openaiIssue = openAiCompatibleConfigError(openaiConfig)
          const fallbackOpenAi = async (failure: unknown): Promise<Buffer> => {
            if (combinedSignal.aborted || isCompanionSilent(ctx)) throw failure
            if (edgeEnabled) {
              try {
                ctx.logger.warn('[avenlo-voice] OpenAI-compatible TTS failed for broadcast; falling back to free Edge Whale Girl TTS')
                return await synthesizeEdgeWhaleWithCache(speakText, speechRate, combinedSignal)
              } catch (edgeError) {
                if (isSignalAborted(combinedSignal) || isCompanionSilent(ctx)) throw edgeError
                ctx.logger.warn('[avenlo-voice] free Edge Whale Girl TTS fallback failed; falling back to local Windows SAPI TTS')
              }
            }
            if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
              ctx.logger.warn('[avenlo-voice] OpenAI-compatible TTS failed for broadcast; falling back to local Windows SAPI TTS')
              return await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
            }
            throw failure
          }
          if (openaiIssue !== undefined) {
            return await fallbackOpenAi(openaiIssue)
          }
          const openaiCacheInput: BroadcastCacheInput = {
            baseUrl: openaiConfig.baseUrl,
            region: 'openai-compatible',
            workspaceId: openaiConfig.ttsModel,
            voice: openaiConfig.ttsVoice,
            apiKey: openaiConfig.apiKey ?? 'local-no-key',
            speakText: cleanedSpeakText,
            speechRate,
          }
          const cached = await getBroadcastCache().read(openaiCacheInput, combinedSignal)
          if (cached !== undefined) return cached
          try {
            const pcm = await synthesizeOpenAiCompatibleSpeech(openaiConfig, cleanedSpeakText, combinedSignal)
            if (!combinedSignal.aborted && !isCompanionSilent(ctx)) {
              enqueueCacheWrite(openaiCacheInput, pcm)
            }
            return pcm
          } catch (openaiError) {
            return await fallbackOpenAi(openaiError)
          }
        }
        const plan = await readReminderPlan(combinedSignal)
        const speechRate = plan.stored.speechRate ?? DEFAULT_SPEECH_RATE
        const edgeEnabled = isEdgeWhaleTtsEnabled()
        let edgeAttempted = false

        // Default built-in Whale Girl uses free Edge Xiaoyi Neural TTS directly (with or without Bailian key).
        if (edgeEnabled && (plan.stored.ttsVoiceId === undefined || plan.issue?.code === 'API_KEY_REQUIRED')) {
          edgeAttempted = true
          try {
            return await synthesizeEdgeWhaleWithCache(speakText, speechRate, combinedSignal)
          } catch (edgeError) {
            if (combinedSignal.aborted || isCompanionSilent(ctx)) throw edgeError
            ctx.logger.warn(
              '[avenlo-voice] free Edge Whale Girl TTS failed for broadcast (%s); falling back',
              edgeError instanceof Error ? edgeError.message : String(edgeError),
            )
            if (plan.issue?.code === 'API_KEY_REQUIRED') {
              if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
                return await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
              }
              throw edgeError
            }
          }
        }

        if (plan.issue !== undefined) {
          if (plan.issue.code === 'API_KEY_REQUIRED' && canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
            return await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
          }
          throw plan.issue
        }

        const { target, cacheInput, systemCacheInput } = await prepareAliyunBroadcastTarget(
          speakText,
          plan.resolved,
          plan.stored,
          combinedSignal,
        )
        const cached = await getBroadcastCache().read(cacheInput, combinedSignal)
        if (cached !== undefined) return cached
        const primarySpeech = synthesizeTargetSpeech({
          baseUrl: target.baseUrl,
          apiKey: target.resolved.apiKey,
          voice: target.effectiveVoice,
          rate: speechRate,
          ...(target.useCustom ? { workspaceId: target.resolved.workspaceId } : {}),
        })
        const fallbackSystemSpeech = synthesizeTargetSpeech({
          baseUrl: target.baseUrl,
          apiKey: target.resolved.apiKey,
          voice: target.systemVoice,
          rate: speechRate,
        })
        const fallbackAfterCloudFailure = async (cloudError: unknown): Promise<Buffer> => {
          if (combinedSignal.aborted || isCompanionSilent(ctx)) throw cloudError
          if (!edgeAttempted && edgeEnabled) {
            edgeAttempted = true
            try {
              ctx.logger.warn('[avenlo-voice] cloud TTS synthesis failed for broadcast; falling back to free Edge Whale Girl TTS')
              return await synthesizeEdgeWhaleWithCache(speakText, speechRate, combinedSignal)
            } catch (edgeError) {
              if (isSignalAborted(combinedSignal) || isCompanionSilent(ctx)) throw edgeError
              ctx.logger.warn('[avenlo-voice] free Edge Whale Girl TTS fallback failed; falling back to local Windows SAPI TTS')
            }
          }
          if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
            ctx.logger.warn('[avenlo-voice] cloud TTS synthesis failed for broadcast; falling back to local Windows SAPI TTS')
            return await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
          }
          throw cloudError
        }
        try {
          const pcm = await primarySpeech.synthesize(text, combinedSignal)
          enqueueCacheWrite(cacheInput, pcm)
          return pcm
        } catch (error) {
          if (combinedSignal.aborted || isCompanionSilent(ctx)) throw error
          if (!target.useCustom) {
            return await fallbackAfterCloudFailure(error)
          }
          if (target.failureKey !== undefined) markCustomVoiceFailed(target.failureKey)
          ctx.logger.warn('[avenlo-voice] custom TTS synthesis failed for broadcast; retrying with default system voice')
          try {
            const systemCached = await getBroadcastCache().read(systemCacheInput, combinedSignal)
            if (systemCached !== undefined) return systemCached
            const fallbackPcm = await fallbackSystemSpeech.synthesize(text, combinedSignal)
            enqueueCacheWrite(systemCacheInput, fallbackPcm)
            return fallbackPcm
          } catch (fallbackError) {
            return await fallbackAfterCloudFailure(fallbackError)
          }
        }
      } finally {
        activeReminderAborts.delete(reminderAbort)
      }
    },
    async *synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Buffer> {
      signal.throwIfAborted()
      if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
      if (!text.trim() || text.length > 500) throw new Error('Invalid reminder text')
      const speakText = scrubReminderSecrets(text)
      const reminderAbort = new AbortController()
      activeReminderAborts.add(reminderAbort)
      const combinedSignal = AbortSignal.any([signal, reminderAbort.signal])
      try {
        const storedForProvider = await readStoredProviderConfig()
        if (storedForProvider.provider === 'openai-compatible') {
          combinedSignal.throwIfAborted()
          if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
          const speechRate = storedForProvider.speechRate ?? DEFAULT_SPEECH_RATE
          const cleanedSpeakText = cleanSpokenBroadcastText(speakText)
          const edgeEnabled = isEdgeWhaleTtsEnabled()
          const openaiConfig = await resolveOpenAiCompatibleConfigFor(ctx, process.env, storedForProvider)
          const openaiIssue = openAiCompatibleConfigError(openaiConfig)
          const streamFallbackOpenAi = async function* (failure: unknown): AsyncIterable<Buffer> {
            if (combinedSignal.aborted || isCompanionSilent(ctx)) throw failure
            if (edgeEnabled) {
              const edgeState = { emitted: false }
              try {
                ctx.logger.warn('[avenlo-voice] OpenAI-compatible TTS stream failed; falling back to free Edge Whale Girl TTS')
                yield* streamEdgeWhaleWithCache(speakText, speechRate, combinedSignal, edgeState)
                return
              } catch (edgeError) {
                if (edgeState.emitted || isSignalAborted(combinedSignal) || isCompanionSilent(ctx)) throw edgeError
                ctx.logger.warn('[avenlo-voice] free Edge Whale Girl TTS fallback stream failed; falling back to local Windows SAPI TTS')
              }
            }
            if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
              ctx.logger.warn('[avenlo-voice] OpenAI-compatible TTS stream failed; falling back to local Windows SAPI TTS')
              const localPcm = await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
              yield* yieldBufferedPcm(localPcm, combinedSignal)
              return
            }
            throw failure
          }
          if (openaiIssue !== undefined) {
            yield* streamFallbackOpenAi(openaiIssue)
            return
          }
          const openaiCacheInput: BroadcastCacheInput = {
            baseUrl: openaiConfig.baseUrl,
            region: 'openai-compatible',
            workspaceId: openaiConfig.ttsModel,
            voice: openaiConfig.ttsVoice,
            apiKey: openaiConfig.apiKey ?? 'local-no-key',
            speakText: cleanedSpeakText,
            speechRate,
          }
          const cached = await getBroadcastCache().read(openaiCacheInput, combinedSignal)
          if (cached !== undefined && cached.length > 0) {
            yield* yieldBufferedPcm(cached, combinedSignal)
            return
          }
          try {
            const pcm = await synthesizeOpenAiCompatibleSpeech(openaiConfig, cleanedSpeakText, combinedSignal)
            if (!combinedSignal.aborted && !isCompanionSilent(ctx)) {
              enqueueCacheWrite(openaiCacheInput, pcm)
            }
            yield* yieldBufferedPcm(pcm, combinedSignal)
            return
          } catch (openaiError) {
            yield* streamFallbackOpenAi(openaiError)
            return
          }
        }
        const plan = await readReminderPlan(combinedSignal)
        const speechRate = plan.stored.speechRate ?? DEFAULT_SPEECH_RATE
        const edgeEnabled = isEdgeWhaleTtsEnabled()
        let edgeAttempted = false

        // Default built-in Whale Girl streams directly from free Edge Xiaoyi Neural TTS.
        if (edgeEnabled && (plan.stored.ttsVoiceId === undefined || plan.issue?.code === 'API_KEY_REQUIRED')) {
          edgeAttempted = true
          const edgeState = { emitted: false }
          try {
            yield* streamEdgeWhaleWithCache(speakText, speechRate, combinedSignal, edgeState)
            return
          } catch (edgeError) {
            if (edgeState.emitted || combinedSignal.aborted || isCompanionSilent(ctx)) throw edgeError
            ctx.logger.warn(
              '[avenlo-voice] free Edge Whale Girl TTS stream failed before first chunk (%s); falling back',
              edgeError instanceof Error ? edgeError.message : String(edgeError),
            )
            if (plan.issue?.code === 'API_KEY_REQUIRED') {
              if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
                const localPcm = await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
                yield* yieldBufferedPcm(localPcm, combinedSignal)
                return
              }
              throw edgeError
            }
          }
        }

        if (plan.issue !== undefined) {
          if (plan.issue.code === 'API_KEY_REQUIRED' && canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
            const localPcm = await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
            yield* yieldBufferedPcm(localPcm, combinedSignal)
            return
          }
          throw plan.issue
        }

        const { target, cacheInput, systemCacheInput } = await prepareAliyunBroadcastTarget(
          speakText,
          plan.resolved,
          plan.stored,
          combinedSignal,
        )
        const cached = await getBroadcastCache().read(cacheInput, combinedSignal)
        if (cached !== undefined && cached.length > 0) {
          yield* yieldBufferedPcm(cached, combinedSignal)
          return
        }
        const collected: Buffer[] = []
        let emittedFirstChunk = false
        const primaryStreamSpeech = synthesizeTargetSpeech({
          baseUrl: target.baseUrl,
          apiKey: target.resolved.apiKey,
          voice: target.effectiveVoice,
          rate: speechRate,
          ...(target.useCustom ? { workspaceId: target.resolved.workspaceId } : {}),
        })
        const fallbackStreamSpeech = synthesizeTargetSpeech({
          baseUrl: target.baseUrl,
          apiKey: target.resolved.apiKey,
          voice: target.systemVoice,
          rate: speechRate,
        })
        const streamFallbackAfterCloudFailure = async function* (cloudError: unknown): AsyncIterable<Buffer> {
          if (combinedSignal.aborted || isCompanionSilent(ctx)) throw cloudError
          if (!edgeAttempted && edgeEnabled) {
            edgeAttempted = true
            const edgeState = { emitted: false }
            try {
              ctx.logger.warn('[avenlo-voice] cloud TTS stream failed before first chunk; falling back to free Edge Whale Girl TTS')
              yield* streamEdgeWhaleWithCache(speakText, speechRate, combinedSignal, edgeState)
              return
            } catch (edgeError) {
              if (edgeState.emitted || isSignalAborted(combinedSignal) || isCompanionSilent(ctx)) throw edgeError
              ctx.logger.warn('[avenlo-voice] free Edge Whale Girl TTS fallback stream failed; falling back to local Windows SAPI TTS')
            }
          }
          if (canFallbackRuntimeErrorToLocalSapi(combinedSignal)) {
            ctx.logger.warn('[avenlo-voice] cloud TTS stream failed before first audio chunk; falling back to local Windows SAPI TTS')
            const localPcm = await synthesizeLocalBroadcastWithCache(speakText, speechRate, combinedSignal)
            yield* yieldBufferedPcm(localPcm, combinedSignal)
            return
          }
          throw cloudError
        }
        try {
          for await (const chunk of primaryStreamSpeech.synthesizeStream(text, combinedSignal)) {
            if (chunk.length === 0) continue
            emittedFirstChunk = true
            collected.push(chunk)
            yield chunk
          }
          if (!combinedSignal.aborted && collected.length > 0) {
            enqueueCacheWrite(cacheInput, Buffer.concat(collected))
            return
          }
          if (collected.length === 0) {
            throw new Error('Reminder TTS stream yielded zero audio chunks')
          }
          return
        } catch (error) {
          if (emittedFirstChunk || combinedSignal.aborted || isCompanionSilent(ctx)) throw error
          if (!target.useCustom) {
            yield* streamFallbackAfterCloudFailure(error)
            return
          }
          if (target.failureKey !== undefined) markCustomVoiceFailed(target.failureKey)
          ctx.logger.warn('[avenlo-voice] custom TTS stream failed before first audio chunk; retrying with default system voice')
          let emittedFallbackChunk = false
          const readAborted = (sig: AbortSignal): boolean => sig.aborted
          try {
            const systemCached = await getBroadcastCache().read(systemCacheInput, combinedSignal)
            if (systemCached !== undefined && systemCached.length > 0) {
              yield* yieldBufferedPcm(systemCached, combinedSignal)
              return
            }
            const fallbackCollected: Buffer[] = []
            for await (const chunk of fallbackStreamSpeech.synthesizeStream(text, combinedSignal)) {
              if (chunk.length === 0) continue
              emittedFallbackChunk = true
              fallbackCollected.push(chunk)
              yield chunk
            }
            if (!readAborted(combinedSignal) && fallbackCollected.length > 0) {
              enqueueCacheWrite(systemCacheInput, Buffer.concat(fallbackCollected))
              return
            }
            if (fallbackCollected.length === 0) {
              throw new Error('Fallback system TTS stream yielded zero audio chunks')
            }
          } catch (fallbackError) {
            if (emittedFallbackChunk || readAborted(combinedSignal) || isCompanionSilent(ctx)) throw fallbackError
            yield* streamFallbackAfterCloudFailure(fallbackError)
            return
          }
        }
      } finally {
        activeReminderAborts.delete(reminderAbort)
      }
    },
  })
  const sessionSpeech: AliyunSessionVoiceProviderOptions = {
    resolveConfig: async () => {
      const config = await resolveAliyunConfigFor(ctx)
      const issue = aliyunConfigError(config, 'asr-tts')
      if (issue !== undefined) throw issue
      return { ...config, baseUrl: config.inferenceBaseUrl ?? config.baseUrl }
    },
    resolveVoice: async (config, signal) => {
      const stored = await readStoredProviderConfig()
      let resolved: Awaited<ReturnType<typeof resolveAliyunConfigFor>> | undefined
      const getResolvedConfig = async () => resolved ??= await resolveAliyunConfigFor(ctx, process.env, stored)
      if (stored.ttsVoiceId === undefined) {
        const whaleVoice = await resolveBuiltinWhaleTtsVoiceForPlayback(await getResolvedConfig(), stored, signal)
        if (whaleVoice !== undefined) return whaleVoice
      }
      const voice = resolveTtsVoiceInRegion(aliyunEndpointRegion(config.baseUrl), stored.ttsVoiceId)
      if (!ALIYUN_TTS_SYSTEM_VOICES.some(item => item === voice)
        && await queryAliyunTtsVoiceCached(await getResolvedConfig(), voice, signal) !== 'OK') {
        throw voiceConnectionError('VOICE_UNAVAILABLE')
      }
      return voice
    },
  }
  let asrTtsInstance: AliyunSessionVoiceProvider | undefined
  const getAsrTts = (): AliyunSessionVoiceProvider => {
    if (asrTtsInstance === undefined) {
      asrTtsInstance = new AliyunSessionVoiceProvider(sessionSpeech)
    }
    return asrTtsInstance
  }
  let openaiCompatibleInstance: OpenAiCompatibleSessionVoiceProvider | undefined
  const getOpenAiCompatible = (): OpenAiCompatibleSessionVoiceProvider => {
    if (openaiCompatibleInstance === undefined) {
      openaiCompatibleInstance = new OpenAiCompatibleSessionVoiceProvider({
        resolveConfig: async () => {
          const stored = await readStoredProviderConfig()
          const resolved = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
          const issue = openAiCompatibleConfigError(resolved)
          if (issue !== undefined) throw issue
          return resolved
        },
      })
    }
    return openaiCompatibleInstance
  }
  const selectedAliyun = async (): Promise<VoiceProvider> =>
    ((await readStoredProviderConfig()).transportMode ?? DEFAULT_LIVE_TRANSPORT) === 'asr-tts' ? getAsrTts() : getOmni()
  const aliyun: VoiceProvider = {
    kind: 'aliyun',
    status: async () => {
      const stored = await readStoredProviderConfig()
      const transportMode = stored.transportMode ?? DEFAULT_LIVE_TRANSPORT
      const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
      const issue = aliyunConfigError(resolved, transportMode)
      const voiceId = transportMode === 'omni'
        ? (resolved.voiceId ?? config.voice ?? DEFAULT_LIVE_VOICE)
        : resolveTtsVoiceInRegion(resolved.region, stored.ttsVoiceId)
      return {
        kind: 'aliyun',
        ready: issue === undefined,
        hasKey: Boolean(resolved.apiKey),
        voices: [],
        model: transportMode === 'omni' ? resolved.model : ALIYUN_TTS_VOICE_MODEL,
        voiceId,
        ...(issue === undefined ? {} : { error: issue.message }),
      }
    },
    start: async (input, events) => (await selectedAliyun()).start(input, events),
  }
  const registry = new LiveCallRegistry(
    sessionId => ctx.agents.roots().find(agent => agent.session.id === sessionId),
    {
      ctx,
      aliyun,
      turnSettleMs: config.turnSettleMs ?? DEFAULT_TURN_SETTLE_MS,
      turnContinuationMs: config.turnContinuationMs ?? DEFAULT_TURN_CONTINUATION_MS,
      instructions: sessionId => renderLiveInstructions(
        renderCompanionContext(ctx, sessionId),
        {
          memory: renderMemoryContext(ctx, sessionId),
          recentConversation: renderRecentConversationContext(ctx, sessionId),
        },
      ),
      prepareDial: async ({ voice: requestedVoice, signal }) => {
        const stored = await readStoredProviderConfig()
        if (stored.provider === 'openai-compatible') {
          const resolved = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
          const issue = openAiCompatibleConfigError(resolved)
          if (issue !== undefined) throw issue
          return {
            voice: resolved.ttsVoice,
            sessionOwned: true,
            provider: {
              kind: 'openai-compatible',
              sessionOwned: true,
              status: () => getOpenAiCompatible().status(),
              start: (input, events) => getOpenAiCompatible().startWithResolved(resolved, input, events),
            },
          }
        }
        const transportMode = stored.transportMode ?? DEFAULT_LIVE_TRANSPORT
        const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
        const issue = aliyunConfigError(resolved, transportMode)
        if (issue !== undefined) throw issue
        if (transportMode === 'omni') {
          const customVoiceIds = (stored.customVoices ?? [])
            .filter(item => item.targetModel !== ALIYUN_TTS_VOICE_MODEL)
            .map(item => item.id)
          const builtinWhaleOmni = resolved.voiceId === undefined && requestedVoice === undefined
            ? await resolveBuiltinWhaleOmniVoiceForDial(resolved, stored)
            : undefined
          const candidate = resolved.voiceId
            ?? builtinWhaleOmni
            ?? (requestedVoice !== undefined && (isLiveVoice(requestedVoice) || customVoiceIds.includes(requestedVoice))
              ? requestedVoice
              : undefined)
          const effectiveCustomIds = builtinWhaleOmni !== undefined
            ? [...customVoiceIds, builtinWhaleOmni]
            : customVoiceIds
          const voice = resolveLiveVoice(candidate, {
            fallback: config.voice ?? DEFAULT_LIVE_VOICE,
            customVoiceIds: effectiveCustomIds,
          })
          return {
            voice,
            sessionOwned: false,
            provider: {
              kind: 'aliyun',
              sessionOwned: false,
              status: () => aliyun.status(),
              start: (input, events) => getOmni().startWithConfig(resolved, input, events),
            },
          }
        }
        const ttsConfig = { ...resolved, baseUrl: resolved.inferenceBaseUrl ?? resolved.baseUrl }
        const builtinWhaleTts = stored.ttsVoiceId === undefined
          ? await resolveBuiltinWhaleTtsVoiceForPlayback(resolved, stored, signal)
          : undefined
        const voice = builtinWhaleTts ?? resolveTtsVoiceInRegion(aliyunEndpointRegion(ttsConfig.baseUrl), stored.ttsVoiceId)
        if (builtinWhaleTts === undefined
          && !ALIYUN_TTS_SYSTEM_VOICES.some(item => item === voice)
          && await queryAliyunTtsVoiceCached(resolved, voice, signal) !== 'OK') {
          throw voiceConnectionError('VOICE_UNAVAILABLE')
        }
        return {
          voice,
          sessionOwned: true,
          provider: {
            kind: 'aliyun',
            sessionOwned: true,
            status: () => aliyun.status(),
            start: (input, events) => getAsrTts().startWithResolved({ config: ttsConfig, voice }, input, events),
          },
        }
      },
    },
  )
  ctx.provide('avenloVoicePresence', {
    hasActiveCall: (sessionId?: string) => registry.hasActiveCall(sessionId),
    activeCallCount: () => registry.activeCallCount(),
    verifiedAsrTextForMessage: (sessionId: string, messageId: string) =>
      registry.verifiedAsrTextForMessage(sessionId, messageId),
  })
  const MAX_SINGLE_UTTERANCE_ASR_BYTES = 1_920_000
  const SINGLE_UTTERANCE_CHUNK_BYTES = 6_400
  const friendlyAsrError = (error: unknown): Error => {
    if (error instanceof LiveVoiceError) {
      if (error.code === 'API_KEY_REQUIRED') {
        return new Error('请先在「设置 → 语音通话」配置阿里云百炼 API Key 后再使用语音回复哦~')
      }
      if (error.code === 'API_KEY_INVALID') {
        return new Error('阿里云百炼 API Key 无效或无权限，请检查「设置 → 语音通话」中的 Key 与地域配置。')
      }
      if (error.code === 'INVALID_BASE_URL') {
        return new Error('阿里云百炼服务地址配置无效，请检查「设置 → 语音通话」接口地址设置。')
      }
      if (error.code === 'REGION_MISMATCH' || error.code === 'WORKSPACE_ID_REQUIRED') {
        return new Error('阿里云百炼工作空间与当前地域不匹配或未填写，请检查「设置 → 语音通话」配置。')
      }
      if (error.kind === 'quota' || error.status === 429 || error.upstreamStatus === 429) {
        return new Error('阿里云语音识别配额或请求频率已达上限，请稍后再试~')
      }
      if (error.kind === 'network') {
        return new Error('语音识别网络连接异常，请检查网络或代理设置后重试~')
      }
      return new Error('语音识别服务暂时不可用，请稍后重试~')
    }
    if (error instanceof Error) {
      if (error.name === 'AbortError' || error.name === 'TimeoutError' || /语音识别(?:超时|已取消)/.test(error.message)) {
        return error
      }
      if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network/i.test(error.message)) {
        return new Error('语音识别网络连接异常，请检查网络或代理设置后重试~')
      }
      if (/429|quota|rate limit|too many requests/i.test(error.message)) {
        return new Error('阿里云语音识别配额或请求频率已达上限，请稍后再试~')
      }
      return error
    }
    return new Error(String(error))
  }
  const friendlyOpenAiAsrError = (error: unknown): Error => {
    if (error instanceof LiveVoiceError) {
      if (error.code === 'API_KEY_REQUIRED') {
        return new Error('远端 OpenAI 兼容语音服务需要配置 API Key，请在「设置 → 语音通话」填写后重试~')
      }
      if (error.code === 'API_KEY_INVALID') {
        return new Error('OpenAI 兼容语音服务 API Key 无效或无权限，请检查「设置 → 语音通话」中的密钥配置。')
      }
      if (error.code === 'INVALID_BASE_URL') {
        return new Error('OpenAI 兼容语音服务地址无效，请填写 https:// 地址或本机 http://127.0.0.1 / localhost 地址。')
      }
      if (error.kind === 'quota' || error.status === 429 || error.upstreamStatus === 429) {
        return new Error('OpenAI 兼容语音识别请求频率已达上限，请稍后再试~')
      }
      if (error.kind === 'network') {
        return new Error('无法连接到 OpenAI 兼容语音识别服务，请确认本机服务已启动或网络正常后重试~')
      }
      return new Error('OpenAI 兼容语音识别服务暂时不可用，请稍后重试~')
    }
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return error
    }
    return new Error('OpenAI 兼容语音识别服务暂时不可用，请稍后重试~')
  }
  ctx.provide('avenloVoiceAsr', {
    async transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted()
      if (!Buffer.isBuffer(pcm16) || pcm16.length === 0 || pcm16.length % 2 !== 0 || pcm16.length > MAX_SINGLE_UTTERANCE_ASR_BYTES) {
        throw new Error('voice: invalid single-utterance PCM16 audio')
      }
      const stored = await readStoredProviderConfig()
      if (stored.provider === 'openai-compatible') {
        const openaiConfig = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
        const issue = openAiCompatibleConfigError(openaiConfig)
        if (issue !== undefined) {
          throw friendlyOpenAiAsrError(issue)
        }
        try {
          return await transcribeOpenAiCompatible(openaiConfig, pcm16, signal)
        } catch (error) {
          throw friendlyOpenAiAsrError(error)
        }
      }
      const config = await resolveAliyunConfigFor(ctx, process.env, stored)
      const issue = aliyunConfigError(config, 'asr-tts')
      if (issue !== undefined) {
        throw friendlyAsrError(issue)
      }
      const inferenceBaseUrl = config.inferenceBaseUrl ?? config.baseUrl
      const segments: string[] = []
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timeout = setTimeout(() => {
          finishError(new Error('语音识别超时，请再试一次~'))
        }, 20_000)
        const onAbort = () => {
          finishError(signal.reason instanceof Error ? signal.reason : new Error('语音识别已取消'))
        }
        let asr: ReturnType<typeof createAliyunAsr> | undefined
        const cleanup = () => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', onAbort)
          void asr?.close().catch(() => {})
        }
        const finishOk = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        const finishError = (error: unknown) => {
          if (settled) return
          settled = true
          cleanup()
          reject(friendlyAsrError(error))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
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
              } catch (sendError) {
                finishError(sendError instanceof Error ? sendError : new Error(String(sendError)))
              }
            },
            onFinal: (text) => {
              const trimmed = text.trim()
              if (trimmed.length > 0) segments.push(trimmed)
            },
            onFinished: () => { finishOk() },
            onError: (error) => { finishError(error) },
          })
        } catch (initError) {
          finishError(initError instanceof Error ? initError : new Error(String(initError)))
        }
      })
      return segments.join(' ').trim()
    },
  })
  ctx.on('avenlo/panic-silent', (silent) => {
    if (silent) {
      abortActiveReminders()
      registry.handleSilentChanged(true)
      void registry.closeAll()
    }
  }, { global: true })
  ctx.on('avenlo/silent-changed', (silent) => {
    if (silent) abortActiveReminders()
    registry.handleSilentChanged(silent)
  }, { global: true })
  ctx.on('avenlo/memory-changed', () => {
    void registry.refreshMemoryInstructions()
  }, { global: true })
  ctx.on('avenlo/memory-updated', () => {
    void registry.refreshMemoryInstructions()
  }, { global: true })
  ctx.on('avenlo/companion-updated', () => {
    void registry.refreshMemoryInstructions()
  }, { global: true })
  ctx.on('avenlo/companion-life-generated', () => {
    void registry.refreshMemoryInstructions()
  }, { global: true })
  ctx.on('session/disposed', (session) => {
    registry.clearVerifiedAsrForSession(session.id)
  }, { global: true })
  ctx.effect(() => () => {
    disposeWindowsLocalSpeechHost()
  }, 'avenlo-voice: dispose local sapi host')
  ctx.effect(() => async () => {
    disposeBuiltinWhaleWarmupTimers()
    abortActiveReminders()
    await Promise.allSettled([...pendingCacheWrites])
    await registry.closeAll()
    registry.clearAllVerifiedAsr()
  }, 'avenlo-voice: close live calls')
  registerLiveVoiceRoutes(ctx, registry, {
    clearBroadcastCache: () => { broadcastCacheInstance?.clear() },
  })
  ctx.effect(() => ctx.commands.register({
    name: 'live',
    description: LIVE_COMMAND_DESCRIPTION,
    input: { hint: '[帮助]' },
    handler: executeLiveCommand,
  }), 'avenlo-voice: /live')
  ctx.logger.debug(BOOT_MARKER)
}
