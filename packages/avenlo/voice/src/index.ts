import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import {
  ALIYUN_TTS_SYSTEM_VOICES,
  ALIYUN_TTS_VOICE_MODEL,
  queryAliyunTtsVoiceCached,
} from './aliyun/voices.js'
import { resolveTtsVoiceInRegion } from './aliyun/voices-catalog.js'
import { aliyunEndpointRegion } from './aliyun/config.js'
import {
  canUseSkydiveOmniLlmConfig,
  createSkydiveOmniLlmAdapter,
  SKYDIVE_OMNI_LLM_PROVIDER,
} from './aliyun/skydive-omni-llm-adapter.js'
import {
  disposeBuiltinWhaleWarmupTimers,
  resolveBuiltinWhaleOmniVoiceForDial,
  resolveBuiltinWhaleTtsVoiceForPlayback,
} from './builtin-whale.js'
import { AliyunSessionVoiceProvider, type AliyunSessionVoiceProviderOptions } from './provider/aliyun-asr-tts.js'
import {
  OpenAiCompatibleSessionVoiceProvider,
  synthesizeOpenAiCompatibleSpeech,
} from './provider/openai-compatible.js'
import type { VoiceProvider } from './provider/types.js'
import { AliyunVoiceProvider } from './aliyun/client.js'
import { executeLiveCommand, LIVE_COMMAND_DESCRIPTION } from './command.js'
import {
  createRecentConversationSnapshotCache,
  isCompanionSilent,
  renderCompanionContext,
  renderMemoryContext,
  renderSkydiveCompanionPersona,
} from './companion-context.js'
import { LiveCallRegistry } from './controller.js'
import { registerVoiceHangupTool } from './hangup-tool.js'
import { BOOT_MARKER, PLUGIN_NAME } from './ids.js'
import { DEFAULT_LIVE_TRANSPORT } from './kinds.js'
import { voiceConnectionError } from './failure.js'
import { renderLiveInstructions } from './prompts.js'
import { registerAsrStreamRoute } from './asr-stream-route.js'
import { registerLiveVoiceRoutes } from './routes.js'
import { createSingleUtteranceAsrService } from './single-utterance-asr.js'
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
import { briefErrorMessage, pickDefined, setBoundedMapEntry } from './host-utils.js'
import {
  buildFeynmanFollowupPrompt,
  createStudyVoiceBridge,
  formatSpokenStudyQuestion,
  type SpeakStudyQuestionResult,
  type StudyVoiceBridge,
  type StudyVoiceBridgeDeps,
  type StudyVoicePromptItem,
  type TranscribeFeynmanOptions,
  type TranscribeFeynmanResult,
} from './study-feynman-bridge.js'

export {
  buildFeynmanFollowupPrompt,
  createStudyVoiceBridge,
  formatSpokenStudyQuestion,
  type SpeakStudyQuestionResult,
  type StudyVoiceBridge,
  type StudyVoiceBridgeDeps,
  type StudyVoicePromptItem,
  type TranscribeFeynmanOptions,
  type TranscribeFeynmanResult,
}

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
      /** 只核验当前控屏通话仍有效的指令，历史转写不能授权执行。 */
      currentSkydiveInstruction?(sessionId: string, messageId: string): string | undefined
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
    /** 只读语音费曼微复测桥接服务（避让实时通话，复用单次 TTS 与单句 ASR）。 */
    avenloStudyVoice: StudyVoiceBridge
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

  const lazy = <T>(create: () => T): (() => T) => {
    let instance: T | undefined
    return () => (instance ??= create())
  }
  const getOmni = lazy(() => new AliyunVoiceProvider(async () => {
    const resolved = await resolveAliyunConfigFor(ctx)
    const issue = aliyunConfigError(resolved, 'omni')
    if (issue !== undefined) throw issue
    return resolved
  }, { transcriptionOnly: false }))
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
  const getBroadcastCache = (): ReturnType<typeof createBroadcastAudioCache> =>
    (broadcastCacheInstance ??= createBroadcastAudioCache())
  const pendingCacheWrites = new Set<Promise<void>>()
  const enqueueCacheWrite = (input: BroadcastCacheInput, pcm: Buffer): void => {
    const writePromise = getBroadcastCache().write(input, pcm).finally(() => { pendingCacheWrites.delete(writePromise) })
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
    setBoundedMapEntry(failedCustomVoices, key, Date.now() + FAILED_CUSTOM_VOICE_TTL_MS, 32)
  }
  const assertReminderActive = (signal: AbortSignal): void => {
    signal.throwIfAborted()
    if (isCompanionSilent(ctx)) throw new Error('Reminder speech suppressed while companion is silent')
  }
  const readReminderPlan = async (signal: AbortSignal) => {
    assertReminderActive(signal)
    const stored = await readStoredProviderConfig()
    const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
    const issue = aliyunConfigError(resolved, 'asr-tts')
    assertReminderActive(signal)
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
    assertReminderActive(signal)
    const configuredVoice = builtinWhaleVoice ?? resolveTtsVoiceInRegion(resolved.region, stored.ttsVoiceId)
    const isCustom = !ALIYUN_TTS_SYSTEM_VOICES.some(item => item === configuredVoice)
    const failureKey = isCustom ? `${region}|${resolved.workspaceId ?? ''}|${configuredVoice}` : undefined
    const skippedCustom = failureKey !== undefined && isCustomVoiceRecentlyFailed(failureKey)
    const effectiveVoice = skippedCustom ? systemVoice : configuredVoice
    const useCustom = isCustom && !skippedCustom
    ctx.logger.debug('[avenlo-voice] resolved broadcast TTS target region=%s custom=%s voice=%s', region, useCustom, effectiveVoice)
    const speechRate = stored.speechRate ?? DEFAULT_SPEECH_RATE
    const mkCache = (voice: string, workspaceId?: string): BroadcastCacheInput =>
      ({ baseUrl, region, workspaceId, voice, apiKey: resolved.apiKey, speakText, speechRate })
    return {
      target: { resolved, baseUrl, region, systemVoice, failureKey, useCustom, effectiveVoice },
      cacheInput: mkCache(effectiveVoice, useCustom ? resolved.workspaceId : undefined),
      systemCacheInput: mkCache(systemVoice),
    }
  }
  const synthesizeTargetSpeech = (target: {
    readonly baseUrl: string
    readonly apiKey: string
    readonly voice: string
    readonly workspaceId?: string
    readonly rate?: number
  }) => createReminderSpeech({ resolve: () => Promise.resolve(target) })
  const canFallbackToLocalSapi = (signal: AbortSignal): boolean =>
    process.platform === 'win32' && !signal.aborted && !isCompanionSilent(ctx)
  const buildEdgeWhaleCacheInput = (speakText: string, speechRate: number): BroadcastCacheInput => ({
    baseUrl: 'edge://ms-tts', region: 'global', workspaceId: undefined,
    voice: EDGE_WHALE_VOICE_ID, apiKey: 'edge-free', speakText, speechRate,
  })
  const runCachedSpeech = async (input: BroadcastCacheInput, signal: AbortSignal, synthesize: () => Promise<Buffer>): Promise<Buffer> => {
    const cached = await getBroadcastCache().read(input, signal)
    if (cached !== undefined) return cached
    const pcm = await synthesize()
    if (!signal.aborted && !isCompanionSilent(ctx)) enqueueCacheWrite(input, pcm)
    return pcm
  }
  const synthesizeEdgeWhaleWithCache = (speakText: string, speechRate: number, signal: AbortSignal): Promise<Buffer> =>
    runCachedSpeech(buildEdgeWhaleCacheInput(speakText, speechRate), signal, () => {
      ctx.logger.debug('[avenlo-voice] synthesizing broadcast with free Edge Whale Girl (%s rate=%s)', EDGE_WHALE_VOICE_ID, speechRate)
      return synthesizeEdgeWhaleSpeech(speakText, signal, { speechRate })
    })
  const yieldBufferedPcm = function* (pcm: Buffer, signal: AbortSignal): Iterable<Buffer> {
    for (let offset = 0; offset < pcm.length; offset += CACHE_STREAM_CHUNK_BYTES) {
      assertReminderActive(signal)
      yield pcm.subarray(offset, Math.min(offset + CACHE_STREAM_CHUNK_BYTES, pcm.length))
    }
  }
  const emitPcm = function* (pcm: Buffer, streamMode: boolean, signal: AbortSignal): Iterable<Buffer> {
    if (streamMode) yield* yieldBufferedPcm(pcm, signal)
    else yield pcm
  }
  const streamEdgeWhaleWithCache = async function* (
    speakText: string, speechRate: number, signal: AbortSignal, state: { emitted: boolean },
  ): AsyncIterable<Buffer> {
    const edgeCacheInput = buildEdgeWhaleCacheInput(speakText, speechRate)
    const cached = await getBroadcastCache().read(edgeCacheInput, signal)
    if (cached !== undefined && cached.length > 0) {
      for (const chunk of yieldBufferedPcm(cached, signal)) { state.emitted = true; yield chunk }
      return
    }
    ctx.logger.debug('[avenlo-voice] streaming broadcast with free Edge Whale Girl (%s rate=%s)', EDGE_WHALE_VOICE_ID, speechRate)
    const collected: Buffer[] = []
    for await (const chunk of synthesizeEdgeWhaleSpeechStream(speakText, signal, { speechRate })) {
      assertReminderActive(signal)
      if (chunk.length === 0) continue
      state.emitted = true
      collected.push(chunk)
      yield chunk
    }
    if (collected.length === 0) throw new Error('Edge Whale Girl TTS stream yielded zero audio chunks')
    if (!signal.aborted && !isCompanionSilent(ctx)) enqueueCacheWrite(edgeCacheInput, Buffer.concat(collected))
  }
  const emitEdgeChoice = async function* (
    speakText: string, speechRate: number, signal: AbortSignal, streamMode: boolean, state: { emitted: boolean },
  ): AsyncIterable<Buffer> {
    if (streamMode) { yield* streamEdgeWhaleWithCache(speakText, speechRate, signal, state); return }
    yield await synthesizeEdgeWhaleWithCache(speakText, speechRate, signal)
  }
  const emitLocalChoice = async function* (
    speakText: string, speechRate: number, signal: AbortSignal, streamMode: boolean,
  ): AsyncIterable<Buffer> {
    ctx.logger.debug('[avenlo-voice] using local Windows SAPI TTS fallback for broadcast')
    const pcm = await runCachedSpeech(
      { baseUrl: 'local://win32-sapi', region: 'beijing', workspaceId: undefined, voice: 'win32-sapi-default', apiKey: 'local-sapi', speakText, speechRate },
      signal,
      () => synthesizeWindowsLocalSpeech(speakText, signal, { speechRate }),
    )
    yield* emitPcm(pcm, streamMode, signal)
  }
  const executeReminderPipeline = async function* (text: string, signal: AbortSignal, streamMode: boolean): AsyncIterable<Buffer> {
    assertReminderActive(signal)
    if (!text.trim() || text.length > 500) throw new Error('Invalid reminder text')
    const speakText = scrubReminderSecrets(text)
    const reminderAbort = new AbortController()
    activeReminderAborts.add(reminderAbort)
    const combinedSignal = AbortSignal.any([signal, reminderAbort.signal])
    const isSpeechSuppressed = (sig: AbortSignal): boolean => sig.aborted || isCompanionSilent(ctx)
    const runEdgeAndLocalFallback = async function* (
      primaryFailure: unknown,
      primaryLabel: string,
      speechRate: number,
      edgeAttempted: boolean,
    ): AsyncIterable<Buffer> {
      if (isSpeechSuppressed(combinedSignal)) throw primaryFailure
      if (!edgeAttempted && isEdgeWhaleTtsEnabled()) {
        const edgeState = { emitted: false }
        try {
          ctx.logger.warn(
            streamMode
              ? `[avenlo-voice] ${primaryLabel} stream failed before first chunk; falling back to free Edge Whale Girl TTS`
              : `[avenlo-voice] ${primaryLabel} failed for broadcast; falling back to free Edge Whale Girl TTS`,
          )
          yield* emitEdgeChoice(speakText, speechRate, combinedSignal, streamMode, edgeState)
          return
        } catch (edgeError) {
          if (edgeState.emitted || isSpeechSuppressed(combinedSignal)) throw edgeError
          ctx.logger.warn(
            streamMode
              ? '[avenlo-voice] free Edge Whale Girl TTS fallback stream failed; falling back to local Windows SAPI TTS'
              : '[avenlo-voice] free Edge Whale Girl TTS fallback failed; falling back to local Windows SAPI TTS',
          )
        }
      }
      if (canFallbackToLocalSapi(combinedSignal)) {
        ctx.logger.warn(
          streamMode
            ? `[avenlo-voice] ${primaryLabel} stream failed before first audio chunk; falling back to local Windows SAPI TTS`
            : `[avenlo-voice] ${primaryLabel} failed for broadcast; falling back to local Windows SAPI TTS`,
        )
        yield* emitLocalChoice(speakText, speechRate, combinedSignal, streamMode)
        return
      }
      throw primaryFailure
    }
    try {
      const storedForProvider = await readStoredProviderConfig()
      if (storedForProvider.provider === 'openai-compatible') {
        assertReminderActive(combinedSignal)
        const speechRate = storedForProvider.speechRate ?? DEFAULT_SPEECH_RATE
        const cleanedSpeakText = cleanSpokenBroadcastText(speakText)
        const openaiConfig = await resolveOpenAiCompatibleConfigFor(ctx, process.env, storedForProvider)
        const openaiIssue = openAiCompatibleConfigError(openaiConfig)
        if (openaiIssue !== undefined) {
          yield* runEdgeAndLocalFallback(openaiIssue, 'OpenAI-compatible TTS', speechRate, false); return
        }
        const openaiCacheInput: BroadcastCacheInput = {
          baseUrl: openaiConfig.baseUrl, region: 'openai-compatible', workspaceId: openaiConfig.ttsModel,
          voice: openaiConfig.ttsVoice, apiKey: openaiConfig.apiKey ?? 'local-no-key', speakText: cleanedSpeakText, speechRate,
        }
        const cached = await getBroadcastCache().read(openaiCacheInput, combinedSignal)
        if (cached !== undefined && (!streamMode || cached.length > 0)) {
          yield* emitPcm(cached, streamMode, combinedSignal); return
        }
        try {
          const pcm = await synthesizeOpenAiCompatibleSpeech(openaiConfig, cleanedSpeakText, combinedSignal)
          if (!combinedSignal.aborted && !isCompanionSilent(ctx)) enqueueCacheWrite(openaiCacheInput, pcm)
          yield* emitPcm(pcm, streamMode, combinedSignal)
          return
        } catch (openaiError) {
          yield* runEdgeAndLocalFallback(openaiError, 'OpenAI-compatible TTS', speechRate, false)
          return
        }
      }

      const plan = await readReminderPlan(combinedSignal)
      const speechRate = plan.stored.speechRate ?? DEFAULT_SPEECH_RATE
      const edgeEnabled = isEdgeWhaleTtsEnabled()
      let edgeAttempted = false
      if (edgeEnabled && (plan.stored.ttsVoiceId === undefined || plan.issue?.code === 'API_KEY_REQUIRED')) {
        edgeAttempted = true
        const edgeState = { emitted: false }
        try {
          yield* emitEdgeChoice(speakText, speechRate, combinedSignal, streamMode, edgeState); return
        } catch (edgeError) {
          if (edgeState.emitted || isSpeechSuppressed(combinedSignal)) throw edgeError
          ctx.logger.warn(
            streamMode
              ? '[avenlo-voice] free Edge Whale Girl TTS stream failed before first chunk (%s); falling back'
              : '[avenlo-voice] free Edge Whale Girl TTS failed for broadcast (%s); falling back',
            briefErrorMessage(edgeError),
          )
          if (plan.issue?.code === 'API_KEY_REQUIRED') {
            if (canFallbackToLocalSapi(combinedSignal)) {
              yield* emitLocalChoice(speakText, speechRate, combinedSignal, streamMode); return
            }
            throw edgeError
          }
        }
      }
      if (plan.issue !== undefined) {
        if (plan.issue.code === 'API_KEY_REQUIRED' && canFallbackToLocalSapi(combinedSignal)) {
          yield* emitLocalChoice(speakText, speechRate, combinedSignal, streamMode); return
        }
        throw plan.issue
      }

      const { target, cacheInput, systemCacheInput } = await prepareAliyunBroadcastTarget(
        speakText, plan.resolved, plan.stored, combinedSignal,
      )
      const cached = await getBroadcastCache().read(cacheInput, combinedSignal)
      if (cached !== undefined && (!streamMode || cached.length > 0)) {
        yield* emitPcm(cached, streamMode, combinedSignal); return
      }
      const mkSpeech = (voice: string, workspaceId?: string) => synthesizeTargetSpeech({
        baseUrl: target.baseUrl, apiKey: target.resolved.apiKey, voice, rate: speechRate, ...pickDefined({ workspaceId }),
      })
      const runSpeechAttempt = async function* (
        speech: ReturnType<typeof mkSpeech>, input: BroadcastCacheInput, emptyErr: string, emittedRef: { emitted: boolean },
      ): AsyncIterable<Buffer> {
        if (!streamMode) {
          const pcm = await speech.synthesize(text, combinedSignal)
          enqueueCacheWrite(input, pcm)
          yield pcm
          return
        }
        const collected: Buffer[] = []
        for await (const chunk of speech.synthesizeStream(text, combinedSignal)) {
          if (chunk.length === 0) continue
          emittedRef.emitted = true
          collected.push(chunk)
          yield chunk
        }
        if (collected.length === 0) throw new Error(emptyErr)
        if (!combinedSignal.aborted) enqueueCacheWrite(input, Buffer.concat(collected))
      }

      const primarySpeech = mkSpeech(target.effectiveVoice, target.useCustom ? target.resolved.workspaceId : undefined)
      const primaryEmitted = { emitted: false }
      try {
        yield* runSpeechAttempt(primarySpeech, cacheInput, 'Reminder TTS stream yielded zero audio chunks', primaryEmitted)
      } catch (error) {
        if (primaryEmitted.emitted || isSpeechSuppressed(combinedSignal)) throw error
        if (!target.useCustom) { yield* runEdgeAndLocalFallback(error, 'cloud TTS', speechRate, edgeAttempted); return }
        if (target.failureKey !== undefined) markCustomVoiceFailed(target.failureKey)
        ctx.logger.warn(
          streamMode
            ? '[avenlo-voice] custom TTS stream failed before first audio chunk; retrying with default system voice'
            : '[avenlo-voice] custom TTS synthesis failed for broadcast; retrying with default system voice',
        )
        const fallbackEmitted = { emitted: false }
        try {
          const systemCached = await getBroadcastCache().read(systemCacheInput, combinedSignal)
          if (systemCached !== undefined && (!streamMode || systemCached.length > 0)) {
            yield* emitPcm(systemCached, streamMode, combinedSignal); return
          }
          yield* runSpeechAttempt(
            mkSpeech(target.systemVoice), systemCacheInput, 'Fallback system TTS stream yielded zero audio chunks', fallbackEmitted,
          )
        } catch (fallbackError) {
          if (fallbackEmitted.emitted || isSpeechSuppressed(combinedSignal)) throw fallbackError
          yield* runEdgeAndLocalFallback(fallbackError, 'cloud TTS', speechRate, edgeAttempted)
        }
      }
    } finally {
      activeReminderAborts.delete(reminderAbort)
    }
  }
  const reminderSpeech = {
    async synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
      const chunks: Buffer[] = []
      for await (const chunk of executeReminderPipeline(text, signal, false)) chunks.push(chunk)
      return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks)
    },
    synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Buffer> {
      return executeReminderPipeline(text, signal, true)
    },
  }
  ctx.provide('avenloReminderSpeech', reminderSpeech)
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
  const getAsrTts = lazy(() => new AliyunSessionVoiceProvider(sessionSpeech))
  const getOpenAiCompatible = lazy(() => new OpenAiCompatibleSessionVoiceProvider({
    resolveConfig: async () => {
      const stored = await readStoredProviderConfig()
      const resolved = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
      const issue = openAiCompatibleConfigError(resolved)
      if (issue !== undefined) throw issue
      return resolved
    },
  }))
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
  const recentCache = createRecentConversationSnapshotCache(ctx)
  const registry = new LiveCallRegistry(
    sessionId => ctx.agents.list().find(agent =>
      agent.session.header.origin !== 'subagent' && agent.session.id === sessionId),
    {
      ctx,
      aliyun,
      turnSettleMs: config.turnSettleMs ?? DEFAULT_TURN_SETTLE_MS,
      turnContinuationMs: config.turnContinuationMs ?? DEFAULT_TURN_CONTINUATION_MS,
      instructions: (sessionId, options) => options?.skydive === true
        ? renderLiveInstructions(renderSkydiveCompanionPersona(ctx, sessionId), options)
        : renderLiveInstructions(
          renderCompanionContext(ctx, sessionId),
          {
            memory: renderMemoryContext(ctx, sessionId),
            recentConversation: recentCache.read(sessionId, options?.refresh),
            ...options,
          },
        ),
      prepareDial: async ({ voice: requestedVoice, signal, skydive }) => {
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
        const transportMode = skydive ? 'asr-tts' : stored.transportMode ?? DEFAULT_LIVE_TRANSPORT
        const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
        // Single-model Skydive runs on `qwen3.8-omni-flash` (Model Studio workspace) + streaming ASR/TTS;
        // validate workspace credentials with `'omni'` rules without dialing Omni Realtime.
        const issue = aliyunConfigError(resolved, skydive ? 'omni' : transportMode)
          ?? (skydive && !canUseSkydiveOmniLlmConfig(resolved) ? voiceConnectionError('WORKSPACE_ID_REQUIRED') : undefined)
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
  const voicePresence = {
    hasActiveCall: (sessionId?: string) => registry.hasActiveCall(sessionId),
    activeCallCount: () => registry.activeCallCount(),
    verifiedAsrTextForMessage: (sessionId: string, messageId: string) =>
      registry.verifiedAsrTextForMessage(sessionId, messageId),
    currentSkydiveInstruction: (sessionId: string, messageId: string) =>
      registry.currentSkydiveInstruction(sessionId, messageId),
  }
  ctx.provide('avenloVoicePresence', voicePresence)
  // KV-Cache static tool freeze: register avenlo_voice_hangup synchronously at chat/super-agent root
  // session creation (never in standard, never mutating tools mid-session on dial/hangup).
  const installedHangupTools = new Map<Agent, () => void>()
  const installStaticHangupTool = (agent: Agent): void => {
    if (disposed) return
    if (agent.session.header.origin === 'subagent') return
    const agentPreset = agent.session.header.agentPreset ?? 'standard'
    if (agentPreset !== 'chat' && agentPreset !== 'super-agent' && agentPreset !== 'study-scaffold' && agentPreset !== 'study-socratic') return
    if (installedHangupTools.has(agent)) return
    const dispose = registerVoiceHangupTool({
      agent,
      isCallActive: () => registry.hasActiveCall(agent.session.id),
      isSkydiveCall: () => registry.isSkydiveCall(agent.session.id),
      requestHangup: (params) => { registry.requestToolHangup(agent.session.id, params) },
    })
    installedHangupTools.set(agent, dispose)
  }
  const disposeStaticHangupTool = (agent: Agent): void => {
    const dispose = installedHangupTools.get(agent)
    if (dispose === undefined) return
    installedHangupTools.delete(agent)
    dispose()
  }
  for (const agent of ctx.agents.list()) installStaticHangupTool(agent)
  ctx.on('agent/created', ({ agent }) => { installStaticHangupTool(agent) })
  ctx.on('agent/disposed', ({ agent }) => { disposeStaticHangupTool(agent) })
  ctx.effect(() => () => {
    for (const dispose of installedHangupTools.values()) dispose()
    installedHangupTools.clear()
  }, 'avenlo-voice: static hangup tools')
  const voiceAsr = createSingleUtteranceAsrService(ctx)
  ctx.provide('avenloVoiceAsr', voiceAsr)
  ctx.provide('avenloStudyVoice', createStudyVoiceBridge({
    voicePresence,
    reminderSpeech,
    voiceAsr,
    isSilent: () => isCompanionSilent(ctx),
    logger: ctx.logger,
  }))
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
  const onRefreshMemory = (): void => { void registry.refreshMemoryInstructions() }
  PluginState.subscribeAvenloMemoryChanged(ctx, onRefreshMemory, { global: true })
  PluginState.subscribeAvenloMemoryUpdated(ctx, onRefreshMemory, { global: true })
  ctx.on('avenlo/companion-life-generated', onRefreshMemory, { global: true })
  ctx.on('avenlo/companion-updated', (detail) => {
    if (detail.kind !== 'mood' && detail.kind !== 'vitals') onRefreshMemory()
  }, { global: true })
  ctx.on('session/disposed', (session) => {
    recentCache.delete(session.id)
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
  registerAsrStreamRoute(ctx)
  ctx.inject(['llm'], (llmCtx) => {
    const adapter = createSkydiveOmniLlmAdapter({
      resolveConfig: () => resolveAliyunConfigFor(llmCtx),
      resolveAttachments: () => llmCtx.get('attachments'),
    })
    llmCtx.effect(
      () => llmCtx.llm.registerAdapter([SKYDIVE_OMNI_LLM_PROVIDER], adapter),
      'avenlo-voice: skydive omni llm adapter',
    )
  })
  ctx.effect(() => ctx.commands.register({
    name: 'live',
    description: LIVE_COMMAND_DESCRIPTION,
    input: { hint: '[帮助]' },
    handler: executeLiveCommand,
  }), 'avenlo-voice: /live')
  ctx.logger.debug(BOOT_MARKER)
}
