import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { aliyunEndpointRegion, requiresOmniWorkspace, type AliyunConfig } from './aliyun/config.js'
import { ALIYUN_DEFAULT_MODEL, type AliyunRegion } from './aliyun/protocol.js'
import {
  ALIYUN_TTS_VOICE_MODEL,
  createAliyunTtsVoice,
  createAliyunVoice,
  isAliyunTtsVoiceKnownReady,
  listAliyunTtsVoices,
  markAliyunTtsVoiceReady,
  queryAliyunTtsVoiceCached,
} from './aliyun/voices.js'
import { briefErrorMessage } from './host-utils.js'
import {
  mutateStoredProviderConfig,
  type StoredBuiltinWhaleBinding,
  type StoredProviderConfig,
} from './settings.js'

const BUILTIN_WHALE_ASSET_URL = new URL('./client/assets/bigfish-whale-ref.mp3', import.meta.url).href
const BUILTIN_WHALE_OMNI_PREFIX = 'whale'
const BUILTIN_WHALE_TTS_PREFIX = 'whaletts'
const ENROLL_FAILURE_COOLDOWN_MS = 60_000
const PLAYBACK_ENROLL_WAIT_MS = 8_000
const PLAYBACK_DEPLOY_POLL_BUDGET_MS = 6_000
const PLAYBACK_DEPLOY_POLL_INTERVAL_MS = 1_200
const WARMUP_POLL_DELAYS_MS = [3_000, 6_000, 10_000, 15_000] as const
const WHALE_CUSTOM_NAME_RE = /鲸鱼娘|大肥鱼|whale|bigfish/iu

/** 内置鲸鱼娘云端 CosyVoice 复刻状态（供设置界面与诊断回显，绝不含密钥）。 */
export type BuiltinWhaleTtsState = 'unconfigured' | 'idle' | 'deploying' | 'ready' | 'failed'

function findClonedWhaleCustomVoiceId(stored: StoredProviderConfig, kind: 'tts' | 'omni'): string | undefined {
  return stored.customVoices?.find((entry) => {
    const isTts = entry.targetModel === ALIYUN_TTS_VOICE_MODEL
    return (kind === 'tts' ? isTts : !isTts)
      && (WHALE_CUSTOM_NAME_RE.test(entry.name) || entry.id.toLowerCase().includes('whale'))
  })?.id
}

function resolveBoundOrClonedWhaleVoice(kind: 'tts' | 'omni', config: AliyunConfig, stored: StoredProviderConfig): string | undefined {
  const bound = isBuiltinWhaleBindingCurrent(stored.builtinWhale, config)
    ? (kind === 'tts' ? stored.builtinWhale?.ttsVoiceId : stored.builtinWhale?.omniVoiceId)
    : undefined
  return bound ?? findClonedWhaleCustomVoiceId(stored, kind)
}

async function awaitWithinBudget<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race<T | undefined>([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { resolve(undefined) }, timeoutMs)
        timer.unref()
        if (signal !== undefined) {
          onAbort = () => { resolve(undefined) }
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

const inflightEnrollments = new Map<string, Promise<string | undefined>>()
const failedEnrollCooldowns = new Map<string, number>()
const runtimeTtsStates = new Map<string, 'deploying' | 'ready' | 'failed'>()
const warmupPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
let warmupEpoch = 0

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let onAbort: (() => void) | undefined
    const timer = setTimeout(() => {
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref()
    if (signal !== undefined) {
      onAbort = () => {
        clearTimeout(timer)
        resolve(false)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

async function clearStaleBuiltinWhaleTtsId(config: AliyunConfig, staleVoiceId: string): Promise<void> {
  await mutateStoredProviderConfig((current) => {
    if (!isBuiltinWhaleBindingCurrent(current.builtinWhale, config)) return current
    if (current.builtinWhale?.ttsVoiceId !== staleVoiceId) return current
    const { ttsVoiceId: _stale, ...restBinding } = current.builtinWhale
    if (restBinding.omniVoiceId === undefined) {
      const { builtinWhale: _dropped, ...rest } = current
      return rest
    }
    return { ...current, builtinWhale: restBinding }
  })
}

function cancelWarmupPoll(key: string): void {
  const existing = warmupPollTimers.get(key)
  if (existing !== undefined) {
    clearTimeout(existing)
    warmupPollTimers.delete(key)
  }
}

function scheduleWarmupReadinessPoll(
  config: AliyunConfig,
  voiceId: string,
  stepIndex = 0,
  epoch = warmupEpoch,
): void {
  if (process.env.VITEST === 'true' || stepIndex < 0 || epoch !== warmupEpoch) return
  const delay = WARMUP_POLL_DELAYS_MS.at(stepIndex)
  if (delay === undefined) return
  const key = enrollDedupKey('tts', config)
  cancelWarmupPoll(key)
  const timer = setTimeout(() => {
    warmupPollTimers.delete(key)
    if (epoch !== warmupEpoch) return
    void queryAliyunTtsVoiceCached(config, voiceId).then((status) => {
      if (epoch !== warmupEpoch) return
      if (status === 'OK') {
        runtimeTtsStates.set(key, 'ready')
        return
      }
      if (status === 'DEPLOYING') {
        runtimeTtsStates.set(key, 'deploying')
        scheduleWarmupReadinessPoll(config, voiceId, stepIndex + 1, epoch)
        return
      }
      if (status === 'UNDEPLOYED') {
        runtimeTtsStates.set(key, 'failed')
        void clearStaleBuiltinWhaleTtsId(config, voiceId).catch((error: unknown) => {
          console.warn('[avenlo-voice] stale builtin-whale TTS id cleanup skipped:', briefErrorMessage(error))
        })
      }
    }).catch(() => {
      if (epoch !== warmupEpoch) return
      if (stepIndex + 1 < WARMUP_POLL_DELAYS_MS.length) {
        scheduleWarmupReadinessPoll(config, voiceId, stepIndex + 1, epoch)
      }
    })
  }, delay)
  timer.unref()
  warmupPollTimers.set(key, timer)
}

/** 计算阿里云 API Key 的短哈希指纹，用于区分不同账号下的内置音色绑定。 */
export function builtinWhaleKeyHash(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16)
}

function effectiveRegion(config: AliyunConfig): AliyunRegion {
  return config.region ?? aliyunEndpointRegion(config.baseUrl) ?? 'beijing'
}

/** 校验已落盘的内置鲸鱼娘云端音色绑定是否匹配当前密钥、地域与业务空间。 */
export function isBuiltinWhaleBindingCurrent(
  binding: StoredBuiltinWhaleBinding | undefined,
  config: AliyunConfig,
): boolean {
  if (binding === undefined || config.apiKey.length === 0) return false
  return binding.keyHash === builtinWhaleKeyHash(config.apiKey)
    && (binding.region ?? 'beijing') === effectiveRegion(config)
    && (binding.workspaceId ?? '') === (config.workspaceId ?? '')
}

function isAutoEnrollAllowed(): boolean {
  return process.env.VITEST !== 'true' || process.env.AVENLO_VOICE_TEST_AUTO_ENROLL === '1'
}

function enrollDedupKey(kind: 'tts' | 'omni', config: AliyunConfig): string {
  return `${kind}|${effectiveRegion(config)}|${config.workspaceId ?? ''}|${builtinWhaleKeyHash(config.apiKey)}`
}

function inFailureCooldown(key: string): boolean {
  const expiresAt = failedEnrollCooldowns.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt > Date.now()) return true
  failedEnrollCooldowns.delete(key)
  return false
}

/** 读取内置鲸鱼娘（大肥鱼）参考原声并编码为 `data:audio/mpeg;base64,...` URI。 */
async function loadBuiltinWhaleAudioDataUri(sourceUrl: string = BUILTIN_WHALE_ASSET_URL): Promise<string> {
  if (/^data:audio\/[^;]+;base64,[a-z0-9+/=]+$/iu.test(sourceUrl)) {
    return sourceUrl
  }
  const bytes = await readFile(new URL(sourceUrl))
  if (bytes.byteLength === 0) {
    throw new Error('Built-in whale reference audio is empty')
  }
  return `data:audio/mpeg;base64,${bytes.toString('base64')}`
}

async function persistBuiltinWhaleId(
  kind: 'tts' | 'omni',
  config: AliyunConfig,
  voiceId: string,
): Promise<void> {
  const region = effectiveRegion(config)
  const keyHash = builtinWhaleKeyHash(config.apiKey)
  const workspaceId = config.workspaceId
  await mutateStoredProviderConfig((current) => {
    const existing = isBuiltinWhaleBindingCurrent(current.builtinWhale, config) ? current.builtinWhale : undefined
    const nextBinding: StoredBuiltinWhaleBinding = {
      ...existing,
      region,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      keyHash,
      ...(kind === 'tts' ? { ttsVoiceId: voiceId } : { omniVoiceId: voiceId }),
    }
    return { ...current, builtinWhale: nextBinding }
  })
}

/**
 * 自动将内置鲸鱼娘参考原声提交至阿里云百炼复刻 CosyVoice 播报音色并静默落盘。
 * 同一账号与地域内自动去重，失败时进入冷却窗口并安全回退，不阻塞主链路。
 * @param config - 已解析的阿里云百炼配置。
 * @param stored - 当前持久化语音配置。
 * @returns 已就绪或新提交的 CosyVoice 音色 ID；未配置密钥或失败时返回 `undefined`。
 */
function runDeduplicatedEnroll(
  kind: 'tts' | 'omni',
  config: AliyunConfig,
  forceRetry: boolean | undefined,
  run: (key: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const key = enrollDedupKey(kind, config)
  if (forceRetry === true) {
    failedEnrollCooldowns.delete(key)
    if (kind === 'tts' && runtimeTtsStates.get(key) === 'failed') runtimeTtsStates.delete(key)
  }
  if (inFailureCooldown(key)) return Promise.resolve(undefined)
  const pending = inflightEnrollments.get(key)
  if (pending !== undefined) return pending
  if (kind === 'tts') runtimeTtsStates.set(key, 'deploying')
  const task = run(key).catch((error: unknown) => {
    console.warn(`[avenlo-voice] builtin whale ${kind === 'tts' ? 'TTS' : 'Omni'} enrollment failed: ${briefErrorMessage(error)}`)
    if (kind === 'tts') runtimeTtsStates.set(key, 'failed')
    failedEnrollCooldowns.set(key, Date.now() + ENROLL_FAILURE_COOLDOWN_MS)
    return undefined
  }).finally(() => {
    inflightEnrollments.delete(key)
  })
  inflightEnrollments.set(key, task)
  return task
}

export async function ensureBuiltinWhaleTtsVoice(
  config: AliyunConfig,
  stored: StoredProviderConfig,
  options?: { readonly forceRetry?: boolean },
): Promise<string | undefined> {
  if (config.apiKey.length === 0) return undefined
  if (isBuiltinWhaleBindingCurrent(stored.builtinWhale, config) && stored.builtinWhale?.ttsVoiceId !== undefined) {
    return stored.builtinWhale.ttsVoiceId
  }
  return runDeduplicatedEnroll('tts', config, options?.forceRetry, async (key) => {
    // 优先复用当前账号下已存在的 whaletts 音色，避免重复创建消耗百炼复刻配额。
    try {
      const listed = await listAliyunTtsVoices(config, { prefix: BUILTIN_WHALE_TTS_PREFIX })
      const existing = listed.find(item => item.status === 'OK') ?? listed.find(item => item.status === 'DEPLOYING')
      if (existing !== undefined) {
        await persistBuiltinWhaleId('tts', config, existing.voiceId)
        if (existing.status === 'OK') markAliyunTtsVoiceReady(config, existing.voiceId)
        runtimeTtsStates.set(key, existing.status === 'OK' ? 'ready' : 'deploying')
        return existing.voiceId
      }
    } catch (error: unknown) {
      console.warn('[avenlo-voice] builtin-whale TTS voice list unavailable, falling back to clone:', briefErrorMessage(error))
    }
    const created = await createAliyunTtsVoice(config, {
      kind: 'clone',
      audioDataUri: await loadBuiltinWhaleAudioDataUri(),
      prefix: BUILTIN_WHALE_TTS_PREFIX,
      languageHints: ['zh'],
    })
    await persistBuiltinWhaleId('tts', config, created.voiceId)
    runtimeTtsStates.set(key, 'deploying')
    return created.voiceId
  })
}

/**
 * 自动将内置鲸鱼娘参考原声提交至阿里云百炼复刻 Qwen-Omni 实时音色并静默落盘。
 * @param config - 已解析的阿里云百炼配置。
 * @param stored - 当前持久化语音配置。
 * @returns 可立即使用的 Omni 音色 ID；缺少必要条件或失败时返回 `undefined`。
 */
export async function ensureBuiltinWhaleOmniVoice(
  config: AliyunConfig,
  stored: StoredProviderConfig,
  options?: { readonly forceRetry?: boolean },
): Promise<string | undefined> {
  if (config.apiKey.length === 0 || requiresOmniWorkspace(config)) return undefined
  if (isBuiltinWhaleBindingCurrent(stored.builtinWhale, config) && stored.builtinWhale?.omniVoiceId !== undefined) {
    return stored.builtinWhale.omniVoiceId
  }
  return runDeduplicatedEnroll('omni', config, options?.forceRetry, async () => {
    try {
      const listed = await listAliyunTtsVoices(config, {
        prefix: BUILTIN_WHALE_OMNI_PREFIX,
        targetModel: ALIYUN_DEFAULT_MODEL,
      })
      const matchesOmniWhale = (item: { readonly voiceId: string; readonly targetModel: string }): boolean => {
        const lower = item.voiceId.toLowerCase()
        return item.targetModel === ALIYUN_DEFAULT_MODEL
          && lower.includes(BUILTIN_WHALE_OMNI_PREFIX)
          && !lower.includes(BUILTIN_WHALE_TTS_PREFIX)
      }
      const existing = listed.find(item => item.status === 'OK' && matchesOmniWhale(item))
        ?? listed.find(item => item.status === 'DEPLOYING' && matchesOmniWhale(item))
      if (existing !== undefined) {
        await persistBuiltinWhaleId('omni', config, existing.voiceId)
        return existing.voiceId
      }
    } catch (error: unknown) {
      console.warn('[avenlo-voice] builtin-whale Omni voice list unavailable, falling back to clone:', briefErrorMessage(error))
    }
    const created = await createAliyunVoice(config, {
      audioDataUri: await loadBuiltinWhaleAudioDataUri(),
      targetModel: ALIYUN_DEFAULT_MODEL,
      prefix: BUILTIN_WHALE_OMNI_PREFIX,
    })
    await persistBuiltinWhaleId('omni', config, created.voiceId)
    return created.voiceId
  })
}

/**
 * 解析默认内置鲸鱼娘在 CosyVoice 播报/通话时的可用云端音色 ID。
 * 已审核通过时直接返回复刻音色；未提交时在后台静默发起复刻并返回 `undefined` 供调用方回退系统音色。
 * @param config - 已解析的阿里云配置。
 * @param stored - 当前持久化语音配置。
 * @param signal - 可选取消信号。
 * @returns 可直接用于合成的鲸鱼娘云端音色 ID，或 `undefined`（使用区域系统回退音色）。
 */
async function waitForTtsVoiceReady(
  config: AliyunConfig,
  voiceId: string,
  signal: AbortSignal | undefined,
  pollBudgetMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const key = enrollDedupKey('tts', config)
  const startEpoch = warmupEpoch
  const deadline = Date.now() + Math.max(0, pollBudgetMs)
  for (;;) {
    if (signal?.aborted) return false
    try {
      const status = await queryAliyunTtsVoiceCached(config, voiceId, signal)
      if (status === 'OK') {
        runtimeTtsStates.set(key, 'ready')
        cancelWarmupPoll(key)
        return true
      }
      if (status === 'UNDEPLOYED') {
        runtimeTtsStates.set(key, 'failed')
        void clearStaleBuiltinWhaleTtsId(config, voiceId).catch((error: unknown) => {
          console.warn('[avenlo-voice] stale builtin-whale TTS id cleanup skipped:', briefErrorMessage(error))
        })
        return false
      }
      if (status === 'DEPLOYING') {
        runtimeTtsStates.set(key, 'deploying')
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          if (startEpoch === warmupEpoch) {
            scheduleWarmupReadinessPoll(config, voiceId, 0, startEpoch)
          }
          return false
        }
        const ok = await sleepAbortable(Math.min(pollIntervalMs, remaining), signal)
        if (!ok) return false
        continue
      }
      return false
    } catch {
      return false
    }
  }
}

export async function resolveBuiltinWhaleTtsVoiceForPlayback(
  config: AliyunConfig,
  stored: StoredProviderConfig,
  signal?: AbortSignal,
  options?: { readonly pollBudgetMs?: number; readonly pollIntervalMs?: number },
): Promise<string | undefined> {
  if (config.apiKey.length === 0) return undefined
  const defaultPollBudget = process.env.VITEST === 'true' ? 0 : PLAYBACK_DEPLOY_POLL_BUDGET_MS
  const pollBudgetMs = options?.pollBudgetMs ?? defaultPollBudget
  const pollIntervalMs = options?.pollIntervalMs ?? PLAYBACK_DEPLOY_POLL_INTERVAL_MS
  const existingVoiceId = resolveBoundOrClonedWhaleVoice('tts', config, stored)
  if (existingVoiceId !== undefined) {
    return (await waitForTtsVoiceReady(config, existingVoiceId, signal, pollBudgetMs, pollIntervalMs)) ? existingVoiceId : undefined
  }
  if (isAutoEnrollAllowed()) {
    const enrolled = await awaitWithinBudget(ensureBuiltinWhaleTtsVoice(config, stored), PLAYBACK_ENROLL_WAIT_MS, signal)
    if (enrolled !== undefined) {
      return (await waitForTtsVoiceReady(config, enrolled, signal, pollBudgetMs, pollIntervalMs)) ? enrolled : undefined
    }
  }
  return undefined
}

/**
 * 解析默认内置鲸鱼娘在 Qwen-Omni 实时通话时的可用云端音色 ID。
 * 已有绑定直接复用；未绑定且允许自动复刻时立即复刻并返回（Omni 复刻即时生效），失败时回退默认官方音色。
 * @param config - 已解析的阿里云配置。
 * @param stored - 当前持久化语音配置。
 * @returns 可用于 Omni 拨号的鲸鱼娘音色 ID，或 `undefined`。
 */
export async function resolveBuiltinWhaleOmniVoiceForDial(
  config: AliyunConfig,
  stored: StoredProviderConfig,
): Promise<string | undefined> {
  if (config.apiKey.length === 0 || requiresOmniWorkspace(config)) return undefined
  const existingVoiceId = resolveBoundOrClonedWhaleVoice('omni', config, stored)
  if (existingVoiceId !== undefined) return existingVoiceId
  return isAutoEnrollAllowed() ? ensureBuiltinWhaleOmniVoice(config, stored) : undefined
}

/**
 * 查询当前配置下内置鲸鱼娘 CosyVoice 云端绑定的脱敏状态（不发网络请求，不暴露密钥）。
 * @param config - 已解析的阿里云配置。
 * @param stored - 当前持久化语音配置。
 * @returns 绑定状态与详细阶段标识。
 */
export function describeBuiltinWhaleTtsState(
  config: AliyunConfig,
  stored: StoredProviderConfig,
): { readonly bound: boolean; readonly state: BuiltinWhaleTtsState } {
  if (config.apiKey.length === 0) return { bound: false, state: 'unconfigured' }
  const key = enrollDedupKey('tts', config)
  const boundVoiceId = resolveBoundOrClonedWhaleVoice('tts', config, stored)
  const runtimeState = runtimeTtsStates.get(key)
  if (boundVoiceId !== undefined) {
    if (isAliyunTtsVoiceKnownReady(config, boundVoiceId)) {
      return { bound: true, state: 'ready' }
    }
    if (runtimeState === 'failed') {
      return { bound: true, state: 'failed' }
    }
    if (runtimeState === 'deploying') {
      return { bound: true, state: 'deploying' }
    }
    return { bound: true, state: 'ready' }
  }
  if (inflightEnrollments.has(key) || runtimeState === 'deploying') {
    return { bound: false, state: 'deploying' }
  }
  if (runtimeState === 'failed' || inFailureCooldown(key)) {
    return { bound: false, state: 'failed' }
  }
  return { bound: false, state: 'idle' }
}

/** 清理后台内置鲸鱼娘审核轮询定时器（供插件卸载时调用）。 */
export function disposeBuiltinWhaleWarmupTimers(): void {
  warmupEpoch += 1
  for (const timer of warmupPollTimers.values()) clearTimeout(timer)
  warmupPollTimers.clear()
}

/** 清空进程内内置鲸鱼娘复刻去重、状态与冷却缓存（仅供测试隔离使用）。 */
export function resetBuiltinWhaleStateForTests(): void {
  disposeBuiltinWhaleWarmupTimers()
  inflightEnrollments.clear()
  failedEnrollCooldowns.clear()
  runtimeTtsStates.clear()
}
