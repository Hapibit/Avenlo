import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialKey, type CredentialProvider, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { inferenceUrl } from './aliyun/asr.js'
import { ALIYUN_TTS_SYSTEM_VOICES, aliyunCustomizationUrl } from './aliyun/voices.js'
import { ALIYUN_TTS_VOICE_MODEL } from './aliyun/voices.js'
import { aliyunEndpointRegion, aliyunInferenceBaseUrl, requiresOmniWorkspace, resolveAliyunConfig, type AliyunConfig } from './aliyun/config.js'
import { aliyunWorkspaceBaseUrl, type AliyunRegion } from './aliyun/protocol.js'
import { voiceConnectionError, LiveVoiceError } from './failure.js'
import { PLUGIN_ID } from './ids.js'
import {
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  isVoiceProviderKind,
  type VoiceProviderKind,
} from './kinds.js'

export interface StoredCustomVoice {
  id: string
  name: string
  targetModel?: string
}

/** 内置鲸鱼娘（大肥鱼）后台自动复刻后的阿里云音色绑定记录（按密钥/地域/工作空间隔离）。 */
export interface StoredBuiltinWhaleBinding {
  ttsVoiceId?: string
  omniVoiceId?: string
  region?: AliyunRegion
  workspaceId?: string
  keyHash?: string
}

export interface StoredProviderConfig {
  provider?: VoiceProviderKind
  transportMode?: 'omni' | 'asr-tts'
  ttsVoiceId?: string
  /** Preferred broadcast speech speed multiplier (`0.75`..`1.5`, default `1.0`). */
  speechRate?: number
  /** Model Studio workspace id; qwen3.8 realtime and voice enrollment require it. */
  workspaceId?: string
  region?: AliyunRegion
  baseUrl?: string
  model?: string
  /** Selected voice: an official catalog value, a cloned voice id, or empty for the built-in default. */
  voiceId?: string
  /** Cloned voice id kept so the custom card stays selectable after picking an official voice. */
  customVoiceId?: string
  /** User-given display name for the cloned voice. */
  voiceName?: string
  /** Saved cloned voices; multiple entries coexist. */
  customVoices?: StoredCustomVoice[]
  /** Silent cloud enrollment IDs for the default built-in Whale Girl voice. */
  builtinWhale?: StoredBuiltinWhaleBinding
  targetModel?: string
  /** Last four characters of the stored key, kept only so the settings page can mask it. */
  keyHint?: string
  /** OpenAI-compatible or local speech server base URL (e.g. `http://127.0.0.1:8000/v1`). */
  openaiBaseUrl?: string
  /** OpenAI-compatible ASR model identifier (default `whisper-1`). */
  openaiAsrModel?: string
  /** OpenAI-compatible TTS model identifier (default `tts-1`). */
  openaiTtsModel?: string
  /** OpenAI-compatible TTS voice identifier (default `alloy`). */
  openaiTtsVoice?: string
  /** Last four characters of the stored OpenAI-compatible key for masked display only. */
  openaiKeyHint?: string
}

/** 解析后的 OpenAI 兼容 / 本机语音服务运行时配置。 */
export interface OpenAiCompatibleConfig {
  /** 规范化后的服务基础地址（无末尾斜杠）；未配置时为空字符串。 */
  readonly baseUrl: string
  /** 可选的 Bearer API Key（本机回环地址可省略，远端 HTTPS 地址必填）。 */
  readonly apiKey?: string
  /** OpenAI 兼容 ASR 模型名。 */
  readonly asrModel: string
  /** OpenAI 兼容 TTS 模型名。 */
  readonly ttsModel: string
  /** OpenAI 兼容 TTS 音色名。 */
  readonly ttsVoice: string
  /** 播报语速倍率（0.75..1.5，默认 `1`）。 */
  readonly speechRate: number
}

export interface AliyunKeyState {
  readonly apiKey?: string
  readonly migrationWarning?: string
}

export const ALIYUN_CREDENTIAL_KEY = credentialKey(PLUGIN_ID, 'aliyun')
export const LEGACY_ALIYUN_CREDENTIAL_KEY = credentialKey('dsh-livevoice', 'aliyun')
/** OpenAI 兼容 / 本机语音提供方独立凭据键，与阿里云密钥完全隔离。 */
export const OPENAI_COMPATIBLE_CREDENTIAL_KEY = credentialKey(PLUGIN_ID, 'openai-compatible')
export const DEFAULT_SPEECH_RATE = 1
export const MIN_SPEECH_RATE = 0.75
export const MAX_SPEECH_RATE = 1.5
const DASHSCOPE_CREDENTIAL_REF = brandString<CredentialRef>('DASHSCOPE_API_KEY')
const PROVIDER_CONFIG_DIR = 'avenlo-voice'
const PROVIDER_CONFIG_FILE = 'config.json'
const MAX_OPENAI_BASE_URL_LENGTH = 2_048
const MAX_OPENAI_MODEL_OR_VOICE_LENGTH = 128
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * 校验并归一化播报语速倍率（0.75..1.5，保留两位小数）。
 * @param value - 待校验的语速数值。
 * @returns 合法范围内的语速倍率；无效时返回 `undefined`。
 */
export function normalizeSpeechRate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < MIN_SPEECH_RATE || value > MAX_SPEECH_RATE) return undefined
  return Math.round(value * 100) / 100
}

/**
 * 校验并规范化阿里云百炼接口地址。
 * @param value - 用户配置的基础 URL 或 WebSocket URL。
 * @returns 合法且受支持的阿里云端点地址；不合法时返回 `undefined`。
 */
export function parseBaseUrl(value: string): string | undefined {
  const trimmed = value.trim()
  try {
    // Both audio inference and enrollment must accept the same configured endpoint.
    inferenceUrl(trimmed)
    aliyunCustomizationUrl(trimmed)
    return trimmed
  } catch { return undefined }
}

function hasCanonicalLoopbackAuthority(raw: string): boolean {
  const schemeSep = raw.indexOf('://')
  if (schemeSep < 0) return false
  const rest = raw.slice(schemeSep + 3)
  const slashIdx = rest.indexOf('/')
  const authority = (slashIdx < 0 ? rest : rest.slice(0, slashIdx)).toLowerCase()
  if (authority.startsWith('[::1]')) {
    return authority === '[::1]' || /^\[::1\]:\d+$/u.test(authority)
  }
  const host = authority.split(':')[0] ?? ''
  return host === 'localhost' || host === '127.0.0.1'
}

/**
 * 校验并规范化 OpenAI 兼容或本机语音服务基础地址。
 * 远端地址仅允许 `https://`；`http://` 仅允许本机回环地址（`localhost`、`127.0.0.1`、`[::1]`）。
 * 拒绝内嵌凭据、查询参数、片段标识、控制字符与非 http/https 协议，并剥离末尾多余斜杠。
 * @param raw - 用户输入的 OpenAI 兼容服务地址。
 * @returns 规范化后的无尾斜杠地址；不合法时返回 `undefined`。
 */
export function parseOpenAiCompatibleBaseUrl(raw: string): string | undefined {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (
    trimmed.length === 0
    || trimmed.length > MAX_OPENAI_BASE_URL_LENGTH
    || /\s/u.test(trimmed)
    || trimmed.includes('?')
    || trimmed.includes('#')
    || /^https?:\/\/[^/?#]*@/iu.test(trimmed)
  ) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  const hostname = url.hostname.toLowerCase()
  if (hostname.length === 0) return undefined
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(hostname) || !hasCanonicalLoopbackAuthority(trimmed)) return undefined
  }
  const normalizedPath = url.pathname.replace(/\/+$/u, '')
  return `${url.origin}${normalizedPath}`
}

/**
 * 判断合法的 OpenAI 兼容服务地址是否指向本机回环主机（`localhost`、`127.0.0.1` 或 `[::1]`）。
 * @param raw - 待检测的基础地址。
 * @returns 指向受信任本机回环地址时返回 `true`。
 */
export function isOpenAiCompatibleLoopbackUrl(raw: string): boolean {
  const normalized = parseOpenAiCompatibleBaseUrl(raw)
  if (normalized === undefined) return false
  try {
    const hostname = new URL(normalized).hostname.toLowerCase()
    return LOOPBACK_HOSTS.has(hostname) && hasCanonicalLoopbackAuthority(normalized)
  } catch {
    return false
  }
}

/**
 * 在不发起网络请求的前提下校验 OpenAI 兼容语音服务配置的本地前置条件。
 * 本机回环地址可不填 API Key；远端 `https://` 地址必须提供 API Key。
 * @param config - 已解析的 OpenAI 兼容语音配置。
 * @returns 缺失或非法配置对应的结构化语音异常；配置可用时返回 `undefined`。
 */
export function openAiCompatibleConfigError(config: OpenAiCompatibleConfig): LiveVoiceError | undefined {
  const normalized = parseOpenAiCompatibleBaseUrl(config.baseUrl)
  if (normalized === undefined) {
    return new LiveVoiceError(
      'signaling',
      400,
      'OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.',
      undefined,
      'INVALID_BASE_URL',
    )
  }
  if (!isOpenAiCompatibleLoopbackUrl(normalized) && !(config.apiKey !== undefined && config.apiKey.trim().length > 0)) {
    return new LiveVoiceError(
      'auth',
      401,
      'API key is required for remote OpenAI-compatible voice endpoints.',
      undefined,
      'API_KEY_REQUIRED',
    )
  }
  return undefined
}

/**
 * Diagnose the locally checkable prerequisites without calling the provider.
 * @param config - Resolved credentials and endpoints.
 * @param mode - Call transport used to decide whether a workspace is mandatory.
 * @returns A safe typed failure or undefined when the local configuration is usable.
 */
export function aliyunConfigError(config: AliyunConfig, mode: 'omni' | 'asr-tts'): LiveVoiceError | undefined {
  if (!config.apiKey) return voiceConnectionError('API_KEY_REQUIRED')
  if (parseBaseUrl(config.baseUrl) === undefined) return voiceConnectionError('INVALID_BASE_URL')
  const region = aliyunEndpointRegion(config.baseUrl)
  if (config.region !== undefined && region !== undefined && config.region !== region) return voiceConnectionError('REGION_MISMATCH')
  if (mode === 'omni' && requiresOmniWorkspace(config)) return voiceConnectionError('WORKSPACE_ID_REQUIRED')
  return undefined
}

/**
 * 解析当前生效的 DSH 主目录路径，供配置与试听缓存复用。
 * @returns 展开后的主目录绝对路径。
 */
export function dshHomeDir(): string {
  const configured = process.env.DSH_HOME?.trim()
  if (configured === undefined || configured.length === 0) return join(homedir(), '.dsh')
  if (configured === '~') return homedir()
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return join(homedir(), configured.slice(2))
  }
  return resolve(configured)
}

function providerConfigPath(): string {
  return join(dshHomeDir(), PROVIDER_CONFIG_DIR, PROVIDER_CONFIG_FILE)
}

function objectBody(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

const MAX_PROVIDER_CONFIG_CACHE_ENTRIES = 32

interface ProviderConfigCacheEntry {
  readonly mtimeMs: number
  readonly size: number
  readonly config: StoredProviderConfig
}

const providerConfigCache = new Map<string, ProviderConfigCacheEntry>()

function normalizeConfigCacheKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function touchProviderConfigCache(key: string, entry: ProviderConfigCacheEntry): void {
  providerConfigCache.delete(key)
  providerConfigCache.set(key, entry)
}

function setProviderConfigCache(key: string, entry: ProviderConfigCacheEntry): void {
  if (providerConfigCache.has(key)) {
    providerConfigCache.delete(key)
  }
  providerConfigCache.set(key, entry)
  while (providerConfigCache.size > MAX_PROVIDER_CONFIG_CACHE_ENTRIES) {
    const oldestKey = providerConfigCache.keys().next().value
    if (oldestKey === undefined) break
    providerConfigCache.delete(oldestKey)
  }
}

/** 清空进程内语音配置读取缓存（用于测试隔离或显式失效）。 */
export function clearProviderConfigCache(): void {
  providerConfigCache.clear()
}

function sanitizeStoredProviderConfig(raw: unknown): StoredProviderConfig {
  const record = objectBody(raw)
  if (record === undefined) return {}
  const config: StoredProviderConfig = {}
  if (isVoiceProviderKind(record.provider)) {
    config.provider = record.provider
  }
  if (record.transportMode === 'omni' || record.transportMode === 'asr-tts') config.transportMode = record.transportMode
  const normalizedSpeechRate = normalizeSpeechRate(record.speechRate)
  if (normalizedSpeechRate !== undefined) config.speechRate = normalizedSpeechRate
  if (typeof record.workspaceId === 'string' && /^[A-Za-z0-9-]+$/u.test(record.workspaceId.trim())) {
    config.workspaceId = record.workspaceId.trim()
  }
  if (record.region === 'beijing' || record.region === 'singapore') {
    config.region = record.region
  }
  if (typeof record.baseUrl === 'string') {
    const baseUrl = parseBaseUrl(record.baseUrl)
    if (baseUrl !== undefined) config.baseUrl = baseUrl
  }
  if (typeof record.model === 'string' && record.model.trim().length > 0) {
    config.model = record.model.trim()
  }
  if (typeof record.voiceId === 'string' && record.voiceId.trim().length > 0) {
    config.voiceId = record.voiceId.trim()
  }
  if (typeof record.customVoiceId === 'string' && record.customVoiceId.trim().length > 0) {
    config.customVoiceId = record.customVoiceId.trim()
  }
  if (typeof record.voiceName === 'string' && record.voiceName.trim().length > 0) {
    config.voiceName = record.voiceName.trim().slice(0, 40)
  }
  if (Array.isArray(record.customVoices)) {
    const voices: StoredCustomVoice[] = []
    for (const entry of record.customVoices) {
      const item = objectBody(entry)
      if (item === undefined) continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      if (id.length === 0) continue
      const name = typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim().slice(0, 40)
        : id
      const targetModel = typeof item.targetModel === 'string' && item.targetModel.trim().length > 0
        ? item.targetModel.trim()
        : undefined
      voices.push({ id, name, ...targetModel === undefined ? {} : { targetModel } })
      if (voices.length >= 20) break
    }
    if (voices.length > 0) config.customVoices = voices
  }
  if (typeof record.ttsVoiceId === 'string' && (ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === record.ttsVoiceId)
    || config.customVoices?.some(voice => voice.id === record.ttsVoiceId && voice.targetModel === ALIYUN_TTS_VOICE_MODEL))) {
    config.ttsVoiceId = record.ttsVoiceId
  }
  // Older configs held one cloned voice; promote it into the library.
  if (config.customVoices === undefined && config.customVoiceId !== undefined) {
    config.customVoices = [{ id: config.customVoiceId, name: config.voiceName ?? config.customVoiceId }]
  }
  if (typeof record.targetModel === 'string' && record.targetModel.trim().length > 0) {
    config.targetModel = record.targetModel.trim()
  }
  if (typeof record.keyHint === 'string' && record.keyHint.length > 0 && record.keyHint.length <= 8) {
    config.keyHint = record.keyHint
  }
  if (typeof record.openaiBaseUrl === 'string') {
    const openaiBaseUrl = parseOpenAiCompatibleBaseUrl(record.openaiBaseUrl)
    if (openaiBaseUrl !== undefined) config.openaiBaseUrl = openaiBaseUrl
  }
  if (
    typeof record.openaiAsrModel === 'string'
    && !CONTROL_CHAR_RE.test(record.openaiAsrModel)
    && record.openaiAsrModel.trim().length > 0
  ) {
    config.openaiAsrModel = record.openaiAsrModel.trim().slice(0, MAX_OPENAI_MODEL_OR_VOICE_LENGTH)
  }
  if (
    typeof record.openaiTtsModel === 'string'
    && !CONTROL_CHAR_RE.test(record.openaiTtsModel)
    && record.openaiTtsModel.trim().length > 0
  ) {
    config.openaiTtsModel = record.openaiTtsModel.trim().slice(0, MAX_OPENAI_MODEL_OR_VOICE_LENGTH)
  }
  if (
    typeof record.openaiTtsVoice === 'string'
    && !CONTROL_CHAR_RE.test(record.openaiTtsVoice)
    && record.openaiTtsVoice.trim().length > 0
  ) {
    config.openaiTtsVoice = record.openaiTtsVoice.trim().slice(0, MAX_OPENAI_MODEL_OR_VOICE_LENGTH)
  }
  if (
    typeof record.openaiKeyHint === 'string'
    && !CONTROL_CHAR_RE.test(record.openaiKeyHint)
    && record.openaiKeyHint.length > 0
    && record.openaiKeyHint.length <= 8
  ) {
    config.openaiKeyHint = record.openaiKeyHint
  }
  const whaleRecord = objectBody(record.builtinWhale)
  if (whaleRecord !== undefined) {
    const binding: StoredBuiltinWhaleBinding = {}
    if (typeof whaleRecord.ttsVoiceId === 'string' && whaleRecord.ttsVoiceId.trim().length > 0) {
      binding.ttsVoiceId = whaleRecord.ttsVoiceId.trim()
    }
    if (typeof whaleRecord.omniVoiceId === 'string' && whaleRecord.omniVoiceId.trim().length > 0) {
      binding.omniVoiceId = whaleRecord.omniVoiceId.trim()
    }
    if (whaleRecord.region === 'beijing' || whaleRecord.region === 'singapore') {
      binding.region = whaleRecord.region
    }
    if (typeof whaleRecord.workspaceId === 'string' && /^[A-Za-z0-9-]+$/u.test(whaleRecord.workspaceId.trim())) {
      binding.workspaceId = whaleRecord.workspaceId.trim()
    }
    if (typeof whaleRecord.keyHash === 'string' && /^[0-9a-f]{16}$/u.test(whaleRecord.keyHash)) {
      binding.keyHash = whaleRecord.keyHash
    }
    if (binding.ttsVoiceId !== undefined || binding.omniVoiceId !== undefined) {
      config.builtinWhale = binding
    }
  }
  return config
}

async function readStoredProviderConfigFromDisk(file: string, key: string): Promise<StoredProviderConfig> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    providerConfigCache.delete(key)
    return {}
  }
  const config = sanitizeStoredProviderConfig(raw)
  try {
    const info = await stat(file)
    setProviderConfigCache(key, { mtimeMs: info.mtimeMs, size: info.size, config })
  } catch {
    providerConfigCache.delete(key)
  }
  return structuredClone(config)
}

/**
 * 读取本地持久化语音配置，保留已保存音色与工作空间设置。
 * 使用 `(mtimeMs, size)` 内存缓存消除高频语音请求重复读盘解析 JSON。
 * @returns 校验清洗后的配置对象。
 */
export async function readStoredProviderConfig(): Promise<StoredProviderConfig> {
  const file = providerConfigPath()
  const key = normalizeConfigCacheKey(file)
  let info: { readonly mtimeMs: number; readonly size: number }
  try {
    info = await stat(file)
  } catch {
    providerConfigCache.delete(key)
    return {}
  }
  const cached = providerConfigCache.get(key)
  if (
    cached !== undefined
    && cached.mtimeMs === info.mtimeMs
    && cached.size === info.size
  ) {
    touchProviderConfigCache(key, cached)
    return structuredClone(cached.config)
  }
  return readStoredProviderConfigFromDisk(file, key)
}

const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200
const LOCK_WAIT_MS = 10_000
const providerConfigQueues = new Map<string, Promise<void>>()

async function renameWithWindowsRetry(temp: string, file: string): Promise<void> {
  let delay = 20
  for (let retries = 0;; retries += 1) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
      if (process.platform !== 'win32' || !WINDOWS_TRANSIENT_RENAME_ERRORS.has(code) || retries >= 8) {
        throw error
      }
    }
    await new Promise<void>(resolveSleep => setTimeout(resolveSleep, delay))
    delay = Math.min(delay * 2, 200)
  }
}

async function isConfigLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    return false
  }
}

function lockHolderExited(record: string): boolean {
  if (!/^\d+\n$/u.test(record)) return false
  const pid = Number(record.trim())
  if (pid === 0 || pid > 0x7fffffff || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function takeOverExitedConfigLock(lockPath: string): Promise<boolean> {
  let record: string
  try {
    record = await readFile(lockPath, 'utf8')
  } catch {
    return false
  }
  if (!lockHolderExited(record)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFile(claim, `${String(process.pid)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'EEXIST' || code === 'EPERM') return false
    throw error
  }
  try {
    const current = await readFile(lockPath, 'utf8').catch(() => undefined)
    if (current !== record || !lockHolderExited(record)) return false
    try {
      await rm(lockPath, { force: true })
      return true
    } catch {
      return false
    }
  } finally {
    await rm(claim, { force: true }).catch(() => {
      // Best-effort takeover claim cleanup.
    })
  }
}

async function withProviderConfigLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const lockPath = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedEperm = false
  for (;;) {
    try {
      await writeFile(lockPath, `${String(process.pid)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      break
    } catch (error) {
      if (!await isConfigLockContention(error, lockPath)) {
        if (process.platform !== 'win32'
          || (error as NodeJS.ErrnoException | null)?.code !== 'EPERM'
          || retriedUnconfirmedEperm) throw error
        retriedUnconfirmedEperm = true
      } else if (await takeOverExitedConfigLock(lockPath)) {
        continue
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for voice settings lock at ${lockPath}`)
    }
    await new Promise<void>(resolveSleep => setTimeout(resolveSleep, delay))
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
  try {
    return await operation()
  } finally {
    await rm(lockPath, { force: true }).catch(() => {
      // Best-effort lock removal.
    })
  }
}

/**
 * 原子写入语音设置文件，失败时尽力清理临时文件。
 * @param config - 待保存的配置内容。
 */
export async function writeProviderConfig(config: StoredProviderConfig): Promise<void> {
  const file = providerConfigPath()
  const key = normalizeConfigCacheKey(file)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`
  const serialized = `${JSON.stringify(config, null, 2)}\n`
  try {
    await writeFile(temp, serialized, { encoding: 'utf8', mode: 0o600 })
    await renameWithWindowsRetry(temp, file)
    await chmod(file, 0o600).catch(() => {
      // Windows has no POSIX mode bits; the atomic write still owns the value.
    })
    try {
      const parsed: unknown = JSON.parse(serialized)
      const normalized = sanitizeStoredProviderConfig(parsed)
      const info = await stat(file)
      setProviderConfigCache(key, { mtimeMs: info.mtimeMs, size: info.size, config: normalized })
    } catch {
      providerConfigCache.delete(key)
    }
  } catch (error) {
    providerConfigCache.delete(key)
    await unlink(temp).catch(() => {
      // The temp file may never have been created; cleanup is best effort.
    })
    throw error
  }
}

/**
 * 通过进程内串行锁与跨进程文件锁原子执行语音设置读-改-写，防止并发修改互相覆盖。
 * @param mutator - 基于最新落盘设置生成或原地修改下一版设置的函数。
 * @returns 已原子落盘后的最新设置对象。
 */
export function mutateStoredProviderConfig(
  mutator: (current: StoredProviderConfig) => StoredProviderConfig | void | Promise<StoredProviderConfig | void>,
): Promise<StoredProviderConfig> {
  const file = providerConfigPath()
  const key = normalizeConfigCacheKey(file)
  const previous = providerConfigQueues.get(file) ?? Promise.resolve()
  const run = previous.then(() => withProviderConfigLock(file, async () => {
    const draft = structuredClone(await readStoredProviderConfigFromDisk(file, key))
    const result = await mutator(draft)
    const next = result === undefined ? draft : result
    await writeProviderConfig(next)
    return next
  }))
  const settled = run.then(() => undefined, () => undefined)
  providerConfigQueues.set(file, settled)
  void settled.finally(() => {
    if (providerConfigQueues.get(file) === settled) providerConfigQueues.delete(file)
  })
  return run
}

function credentialProvider(ctx: Context): CredentialProvider | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get('credentials')
  } catch {
    return undefined
  }
}

function extractApiKey(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const candidate = record as { kind?: unknown; key?: unknown }
  if (candidate.kind !== 'api-key') return undefined
  return typeof candidate.key === 'string' && candidate.key.length > 0 ? candidate.key : undefined
}

/**
 * 读取阿里云 API Key；若新键为空而存在旧 `dsh-livevoice/aliyun` 键，先写新键并回读校验一致后再删除旧键。
 * 全程不输出或记录密钥明文。
 * @param ctx - Host Cordis 上下文。
 * @returns 可用密钥与可选迁移警告。
 */
export async function resolveAliyunKeyState(ctx: Context): Promise<AliyunKeyState> {
  const credentials = credentialProvider(ctx)
  if (credentials === undefined || typeof credentials.readRecord !== 'function') return {}
  try {
    const current = extractApiKey(await credentials.readRecord(ALIYUN_CREDENTIAL_KEY))
    if (current !== undefined) return { apiKey: current }
  } catch {
    // Fall through to legacy lookup if the primary read fails.
  }

  let legacyRecord: Awaited<ReturnType<CredentialProvider['readRecord']>>
  let legacyKey: string | undefined
  try {
    legacyRecord = await credentials.readRecord(LEGACY_ALIYUN_CREDENTIAL_KEY)
    legacyKey = extractApiKey(legacyRecord)
  } catch {
    return {}
  }
  if (legacyKey === undefined || legacyRecord?.kind !== 'api-key') return {}

  if (typeof credentials.modifyRecord !== 'function') {
    return {
      apiKey: legacyKey,
      migrationWarning: 'Credential store is read-only; keeping legacy dsh-livevoice Aliyun key.',
    }
  }
  try {
    await credentials.modifyRecord(ALIYUN_CREDENTIAL_KEY, () => Promise.resolve(legacyRecord))
    const verifiedKey = extractApiKey(await credentials.readRecord(ALIYUN_CREDENTIAL_KEY))
    if (verifiedKey !== legacyKey) {
      return {
        apiKey: legacyKey,
        migrationWarning: 'Aliyun API key migration verification failed; keeping legacy key.',
      }
    }
  } catch {
    return {
      apiKey: legacyKey,
      migrationWarning: 'Aliyun API key migration failed; keeping legacy key.',
    }
  }

  if (typeof credentials.deleteRecord === 'function') {
    try {
      await credentials.deleteRecord(LEGACY_ALIYUN_CREDENTIAL_KEY)
    } catch {
      return {
        apiKey: legacyKey,
        migrationWarning: 'Aliyun API key migrated, but legacy key removal failed.',
      }
    }
  }
  return { apiKey: legacyKey }
}

/**
 * 读取当前阿里云 API Key（必要时触发安全无损迁移）。
 * @param ctx - Host Cordis 上下文。
 * @returns 密钥字符串，未配置时返回 `undefined`。
 */
export async function readAliyunKey(ctx: Context): Promise<string | undefined> {
  return (await resolveAliyunKeyState(ctx)).apiKey
}

export async function aliyunKeyConfigured(ctx: Context, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return (await resolveAliyunConfigFor(ctx, env)).apiKey.length > 0
}

export async function storeAliyunKey(ctx: Context, apiKey: string): Promise<boolean> {
  const credentials = credentialProvider(ctx)
  if (credentials === undefined || typeof credentials.modifyRecord !== 'function') return false
  await credentials.modifyRecord(ALIYUN_CREDENTIAL_KEY, () => Promise.resolve({
    kind: 'api-key' as const,
    key: apiKey,
  }))
  return true
}

/**
 * 读取 OpenAI 兼容 / 本机语音服务独立存储的 API Key。
 * @param ctx - Host Cordis 上下文。
 * @returns 已保存密钥字符串；未保存或凭据服务不可用时返回 `undefined`。
 */
export async function readOpenAiCompatibleKey(ctx: Context): Promise<string | undefined> {
  const credentials = credentialProvider(ctx)
  if (credentials === undefined || typeof credentials.readRecord !== 'function') return undefined
  try {
    return extractApiKey(await credentials.readRecord(OPENAI_COMPATIBLE_CREDENTIAL_KEY))
  } catch {
    return undefined
  }
}

/**
 * 将 OpenAI 兼容 / 本机语音服务的 API Key 写入独立凭据键（绝不触碰阿里云凭据）。
 * @param ctx - Host Cordis 上下文。
 * @param apiKey - 待保存的非空密钥。
 * @returns 成功写入时返回 `true`，凭据服务不可用时返回 `false`。
 */
export async function storeOpenAiCompatibleKey(ctx: Context, apiKey: string): Promise<boolean> {
  const credentials = credentialProvider(ctx)
  if (credentials === undefined || typeof credentials.modifyRecord !== 'function') return false
  await credentials.modifyRecord(OPENAI_COMPATIBLE_CREDENTIAL_KEY, () => Promise.resolve({
    kind: 'api-key' as const,
    key: apiKey,
  }))
  return true
}

/**
 * 删除 OpenAI 兼容 / 本机语音服务独立保存的 API Key。
 * @param ctx - Host Cordis 上下文。
 * @returns 成功删除时返回 `true`，凭据服务不支持删除时返回 `false`。
 */
export async function deleteOpenAiCompatibleKey(ctx: Context): Promise<boolean> {
  const credentials = credentialProvider(ctx)
  if (credentials === undefined || typeof credentials.deleteRecord !== 'function') return false
  await credentials.deleteRecord(OPENAI_COMPATIBLE_CREDENTIAL_KEY)
  return true
}

/**
 * 解析当前生效的 OpenAI 兼容 / 本机语音服务运行时配置。
 * @param ctx - Host Cordis 上下文。
 * @param _env - 可选环境变量来源（保留与阿里云解析签名一致）。
 * @param candidate - 可选未落盘的候选设置。
 * @returns 完整的 OpenAI 兼容配置（不含敏感密钥时省略 `apiKey` 字段）。
 */
export async function resolveOpenAiCompatibleConfigFor(
  ctx: Context,
  _env: NodeJS.ProcessEnv = process.env,
  candidate?: StoredProviderConfig,
): Promise<OpenAiCompatibleConfig> {
  const stored = candidate ?? await readStoredProviderConfig()
  const storedKey = await readOpenAiCompatibleKey(ctx)
  const trimmedKey = storedKey?.trim()
  return {
    baseUrl: stored.openaiBaseUrl ?? '',
    ...(trimmedKey !== undefined && trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
    asrModel: stored.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL,
    ttsModel: stored.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL,
    ttsVoice: stored.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE,
    speechRate: stored.speechRate ?? DEFAULT_SPEECH_RATE,
  }
}

/** Resolve the provider region from candidate settings and the environment default. */
export function resolveConfiguredAliyunRegion(stored: StoredProviderConfig, fallback: AliyunRegion | undefined): AliyunRegion | undefined {
  return stored.region ?? aliyunEndpointRegion(stored.baseUrl ?? '') ?? fallback
}

/**
 * 解析当前百炼配置。官方端点可在语音独立凭据缺省时复用通用凭据引用。
 * @param ctx - Host Cordis 上下文。
 * @param env - 环境变量来源。
 * @param candidate - 可选未落盘的候选设置。
 * @returns 完整的阿里云连接与音色配置。
 */
export async function resolveAliyunConfigFor(
  ctx: Context,
  env: NodeJS.ProcessEnv = process.env,
  candidate?: StoredProviderConfig,
  resolvedKeyOverride?: string | null,
): Promise<AliyunConfig> {
  const base = resolveAliyunConfig(env)
  const stored = candidate ?? await readStoredProviderConfig()
  const storedKey = resolvedKeyOverride === undefined
    ? await readAliyunKey(ctx)
    : (resolvedKeyOverride === null ? undefined : resolvedKeyOverride)
  const region = resolveConfiguredAliyunRegion(stored, base.region)
  const workspaceId = stored.workspaceId ?? base.workspaceId
  const workspaceBase = workspaceId === undefined
    ? undefined
    : aliyunWorkspaceBaseUrl(workspaceId, region)
  const baseUrl = workspaceBase ?? stored.baseUrl ?? (stored.region === undefined ? base.baseUrl : aliyunInferenceBaseUrl(region))
  const sharedKey = storedKey === undefined && parseBaseUrl(baseUrl) !== undefined
    ? (await credentialProvider(ctx)?.resolve(DASHSCOPE_CREDENTIAL_REF))?.value.trim()
    : undefined
  return {
    baseUrl,
    inferenceBaseUrl: aliyunInferenceBaseUrl(region),
    apiKey: storedKey ?? (sharedKey || base.apiKey),
    model: stored.model ?? base.model,
    voiceId: stored.voiceId ?? base.voiceId,
    targetModel: stored.targetModel ?? base.targetModel,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(region === undefined ? {} : { region }),
  }
}

/**
 * 读取当前持久化配置中选中的实时语音服务提供方类型（默认回退 `'aliyun'`）。
 * @param _ctx - Host Cordis 上下文。
 * @param _env - 环境变量来源。
 * @returns 当前生效的 {@link VoiceProviderKind}。
 */
export async function selectLiveProviderKindFor(
  _ctx: Context,
  _env: NodeJS.ProcessEnv = process.env,
): Promise<VoiceProviderKind> {
  const stored = await readStoredProviderConfig()
  return stored.provider === 'openai-compatible' ? 'openai-compatible' : 'aliyun'
}
