/**
 * 移植 slow-stack/mneme（d9947ec）的src/embedding.js:22–97。
 * Copyright (c) 2026 Modusensus, MIT。保留标准embeddings请求和可辨识失败，
 * 去掉静默截断、远端错误正文回显；不读取配置、密钥或自动发起请求。
 */
import { credentialKey, credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { isPlainRecord, pickDefined } from './internal-helpers.ts'
import type { LocalOnnxEmbeddingService } from './local-onnx-embedding.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import {
  MEMORY_BAILIAN_MODELS,
  MEMORY_BAILIAN_REGIONS,
  MEMORY_EMBEDDING_MODES,
  type MemoryBailianEmbeddingSettings,
  type MemoryBailianRegion,
  type MemoryEmbeddingConfig,
  type MemoryEmbeddingMode,
  type MemoryLocalEmbeddingSettings,
  type MemoryRemoteEmbeddingSettings,
  type MemoryScope,
} from './types.ts'

/** 调用方显式提供的服务配置；不复用或探测聊天凭据。 */
export interface EmbeddingConfig { baseUrl: string; model: string; apiKey?: string; dimensions?: number }
/** 单批嵌入请求详细结果契约；整批原子校验维度与有限数。 */
export type BatchEmbeddingResult = { vectors: number[][] | null; reason: string | null }
/** 单次向兼容 `/embeddings` 端点发送的最大输入条数。 */
export const EMBEDDING_BATCH_LIMIT = 16
/** 阿里云百炼 `text-embedding-v4` 单次请求输入上限。 */
export const BAILIAN_V4_BATCH_LIMIT = 10
/** 阿里云百炼北京地域 OpenAI 兼容 Embeddings 官方端点。 */
export const BAILIAN_BEIJING_EMBEDDINGS_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings'
/** 阿里云百炼新加坡地域 OpenAI 兼容 Embeddings 官方端点。 */
export const BAILIAN_SINGAPORE_EMBEDDINGS_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings'

const OFFICIAL_BAILIAN_HOST_PATTERN =
  /^(?:dashscope(?:-intl)?\.aliyuncs\.com|[a-z0-9][a-z0-9-]*\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com)$/iu
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const BAILIAN_CREDENTIAL_REF = credentialRef('DASHSCOPE_API_KEY')
const LLM_BAILIAN_CREDENTIAL_KEY = credentialKey('llm-pi-ai', 'aliyun-bailian')
const VOICE_CREDENTIAL_KEY = credentialKey('avenlo-voice', 'aliyun')
const LEGACY_VOICE_CREDENTIAL_KEY = credentialKey('dsh-livevoice', 'aliyun')

function validateDimensions(dimensions: number | undefined): void {
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 8192)) {
    throw new Error('memory: invalid embedding dimensions')
  }
}

function parseAuthorizedWorkspaces(rawList: unknown, errMessage: string): string[] {
  if (!Array.isArray(rawList)) throw new Error(errMessage)
  const out: string[] = []
  for (const item of rawList as readonly unknown[]) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error(errMessage)
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function parseScopeAuthorizations(
  raw: { readonly authorizeGlobal?: unknown; readonly authorizeSession?: unknown; readonly workspaceIds?: unknown } | undefined,
  prefix: string,
): { readonly authorizeGlobal: boolean; readonly authorizeSession: boolean; readonly workspaceIds: string[] } {
  const authorizeGlobal = raw?.authorizeGlobal ?? false
  const authorizeSession = raw?.authorizeSession ?? false
  if (typeof authorizeGlobal !== 'boolean' || typeof authorizeSession !== 'boolean') {
    throw new Error(`memory: ${prefix}作用域授权开关必须为布尔值。`)
  }
  return {
    authorizeGlobal,
    authorizeSession,
    workspaceIds: parseAuthorizedWorkspaces(raw?.workspaceIds ?? [], `memory: ${prefix}已授权工作区列表格式无效。`),
  }
}

/**
 * 规范化 OpenAI 兼容 Embeddings 端点，自动将北京/新加坡阿里云百炼官方根域名或
 * `/compatible-mode/v1` 补齐至 `/compatible-mode/v1/embeddings`，并拒绝明文 `http:` 百炼域名或内嵌凭据。
 * @param baseUrl - 调用方提供的基准地址或完整 `/embeddings` 地址。
 * @returns 规范化后的 `/embeddings` 请求 URL；空输入返回空字符串。
 */
export function resolveEmbeddingsEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/u, '')
  if (!base) return ''
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '') {
    throw new Error('memory: invalid embedding endpoint')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('memory: invalid embedding endpoint')
  }
  const hostname = url.hostname.toLowerCase()
  if (hostname.endsWith('.aliyuncs.com') || hostname === 'aliyuncs.com') {
    if (url.protocol !== 'https:' || url.port !== '' || !OFFICIAL_BAILIAN_HOST_PATTERN.test(hostname)) {
      throw new Error('memory: invalid embedding endpoint')
    }
    const cleanPath = url.pathname.replace(/\/+$/u, '')
    if (cleanPath === '' || cleanPath === '/compatible-mode' || cleanPath === '/compatible-mode/v1') {
      return `${url.origin}/compatible-mode/v1/embeddings`
    }
    if (cleanPath === '/compatible-mode/v1/embeddings') {
      return `${url.origin}${cleanPath}`
    }
    throw new Error('memory: invalid embedding endpoint')
  }
  return /\/embeddings$/iu.test(base) ? base : `${base}/embeddings`
}

/**
 * 判断候选端点是否为经过严格校验的北京或新加坡阿里云百炼官方 Embeddings HTTPS 端点。
 * @param baseUrl - 候选基准地址或完整端点。
 * @returns 命中北京或新加坡百炼官方兼容端点时为 `true`，否则为 `false`。
 */
export function isOfficialBailianEmbeddingEndpoint(baseUrl: string): boolean {
  try {
    const resolved = resolveEmbeddingsEndpoint(baseUrl)
    if (!resolved) return false
    const parsed = new URL(resolved)
    return parsed.protocol === 'https:'
      && parsed.port === ''
      && OFFICIAL_BAILIAN_HOST_PATTERN.test(parsed.hostname)
      && parsed.pathname === '/compatible-mode/v1/embeddings'
  } catch {
    return false
  }
}

/**
 * 严格校验并规范化本机环回嵌入配置：仅限 `127.0.0.1`、`localhost`、`[::1]`，拒绝内嵌凭据、查询参数与片段。
 * @param config - 待校验的本机嵌入配置。
 * @returns 规范化后的本机嵌入配置。
 */
export function resolveLocalMemoryEmbedding(config: Partial<MemoryLocalEmbeddingSettings>): MemoryLocalEmbeddingSettings {
  const endpointRaw = typeof config.endpoint === 'string' ? config.endpoint.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!endpointRaw || !model) {
    throw new Error('memory: 本机词向量配置需要同时提供非空 endpoint 与 model。')
  }
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(endpointRaw)?.[1]
  if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n\0]/u.test(endpointRaw)) {
    throw new Error('memory: 本机词向量地址必须是无凭据、无查询参数的环回 HTTP(S) 地址（127.0.0.1 / localhost / [::1]）。')
  }
  let parsed: URL
  try {
    parsed = new URL(endpointRaw)
  } catch {
    throw new Error('memory: 本机词向量地址必须是无凭据、无查询参数的环回 HTTP(S) 地址（127.0.0.1 / localhost / [::1]）。')
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol)
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error('memory: 本机词向量地址必须是无凭据、无查询参数的环回 HTTP(S) 地址（127.0.0.1 / localhost / [::1]）。')
  }
  validateDimensions(config.dimensions)
  const normalizedEndpoint = resolveEmbeddingsEndpoint(endpointRaw)
  return {
    endpoint: normalizedEndpoint,
    model,
    ...pickDefined({ dimensions: config.dimensions }),
  }
}

/**
 * 校验并补齐阿里云百炼云端嵌入设置默认值（默认三域授权全关）。
 * @param raw - 可选原始百炼配置对象。
 * @returns 校验通过的完整百炼嵌入设置。
 */
export function resolveBailianMemoryEmbedding(
  raw: Partial<MemoryBailianEmbeddingSettings> | undefined,
): MemoryBailianEmbeddingSettings {
  const region = raw?.region ?? 'beijing'
  const model = raw?.model ?? 'text-embedding-v4'
  if (!(MEMORY_BAILIAN_REGIONS as readonly string[]).includes(region)) {
    throw new Error('memory: 百炼词向量地域不受支持。')
  }
  if (!(MEMORY_BAILIAN_MODELS as readonly string[]).includes(model)) {
    throw new Error('memory: 百炼词向量模型不受支持。')
  }
  return {
    region,
    model,
    ...parseScopeAuthorizations(raw, '百炼'),
  }
}

/**
 * 校验并规范化通用 OpenAI 兼容远端嵌入设置（支持 SiliconFlow / OpenAI / 智谱 / Jina / 局域网代理等）。
 * 默认三域授权全关，绝不未经显式勾选外发记忆正文。
 * @param raw - 原始或部分配置的远端嵌入设置。
 * @returns 完成默认值填充与边界约束的完整远端嵌入设置。
 */
export function resolveRemoteMemoryEmbedding(
  raw: Partial<MemoryRemoteEmbeddingSettings> | undefined,
): MemoryRemoteEmbeddingSettings {
  const endpointRaw = typeof raw?.endpoint === 'string' ? raw.endpoint.trim() : ''
  const model = typeof raw?.model === 'string' ? raw.model.trim() : ''
  if (!endpointRaw || !model) {
    throw new Error('memory: 远端词向量配置需要同时提供非空 endpoint 与 model。')
  }
  const normalizedEndpoint = resolveEmbeddingsEndpoint(endpointRaw)
  if (!normalizedEndpoint) {
    throw new Error('memory: 远端词向量地址格式无效。')
  }
  validateDimensions(raw?.dimensions)
  const apiKeyEnv = typeof raw?.apiKeyEnv === 'string' && raw.apiKeyEnv.trim().length > 0
    ? raw.apiKeyEnv.trim()
    : undefined
  const apiKey = typeof raw?.apiKey === 'string' && raw.apiKey.trim().length > 0
    ? raw.apiKey.trim()
    : undefined
  return {
    endpoint: normalizedEndpoint,
    model,
    ...pickDefined({ apiKeyEnv, apiKey, dimensions: raw?.dimensions }),
    ...parseScopeAuthorizations(raw, '远端词向量'),
  }
}

/**
 * 只读解析通用远端嵌入 API Key：优先显式 apiKey → `credentialRef(apiKeyEnv)` → `env[apiKeyEnv]`。
 * @param settings - 远端嵌入配置（含内联 Key 与环境变量名）。
 * @param credentials - 可选凭据提供器，用于按名称解析受管密钥。
 * @param env - 进程环境变量映射，默认为 `process.env`。
 * @param readLaunchEnv - 可选启动环境变量回退读取器。
 * @returns 解析到的明文 API Key；未配置时返回 `undefined`。
 */
export async function readRemoteEmbeddingKey(
  settings: Pick<MemoryRemoteEmbeddingSettings, 'apiKey' | 'apiKeyEnv'>,
  credentials: Pick<CredentialProvider, 'resolve'> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readLaunchEnv?: (name: string) => string | undefined,
): Promise<string | undefined> {
  const direct = settings.apiKey?.trim()
  if (direct) return direct
  const refName = settings.apiKeyEnv?.trim()
  if (!refName) return undefined
  try {
    const resolved = await credentials?.resolve(credentialRef(refName))
    const val = resolved?.value.trim()
    if (val) return val
  } catch (error) {
    // 回退读取启动环境或进程环境变量
    reportMemoryUnexpectedFallback('readRemoteEmbeddingKey credential lookup fallback', error, 'credential')
  }
  const launchVal = readLaunchEnv?.(refName)?.trim()
  if (launchVal) return launchVal
  const envVal = env[refName]?.trim()
  return envVal ? envVal : undefined
}

/**
 * 只读解析阿里云百炼 API Key：按 `credentialRef('DASHSCOPE_API_KEY')` → `avenlo-voice/aliyun` →
 * `dsh-livevoice/aliyun` → `llm-pi-ai/aliyun-bailian`（同时支持 `record.key` 与 `record.env`）
 * → 启动环境 / `process.env.DASHSCOPE_API_KEY` 顺序读取，绝不改写凭据库。
 * @param credentials - Host 凭据服务实例（未挂载时为 `undefined`）。
 * @param env - 进程环境变量映射。
 * @param readLaunchEnv - 可选启动环境快照读取器（`launchEnvironmentOf(ctx)`）。
 * @returns 首个非空 API Key；均未配置时返回 `undefined`。
 */
export async function readMemoryBailianKey(
  credentials: Pick<CredentialProvider, 'readRecord' | 'resolve'> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readLaunchEnv?: (name: string) => string | undefined,
): Promise<string | undefined> {
  try {
    const resolved = await credentials?.resolve(BAILIAN_CREDENTIAL_REF)
    const key = resolved?.value.trim()
    if (key) return key
  } catch (error) {
    // 继续尝试语音通话/对话模型共享凭据与环境变量回退。
    reportMemoryUnexpectedFallback('readMemoryBailianKey credential ref fallback', error, 'credential')
  }
  for (const id of [VOICE_CREDENTIAL_KEY, LEGACY_VOICE_CREDENTIAL_KEY, LLM_BAILIAN_CREDENTIAL_KEY]) {
    try {
      const record = await credentials?.readRecord(id)
      if (record?.kind === 'api-key') {
        const directKey = record.key?.trim()
        if (directKey) return directKey
        const envMap = record.env
        if (envMap !== undefined && !Array.isArray(envMap)) {
          const dashVal = typeof envMap['DASHSCOPE_API_KEY'] === 'string' ? envMap['DASHSCOPE_API_KEY'].trim() : ''
          if (dashVal) return dashVal
          for (const candidate of Object.values(envMap)) {
            const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
            if (trimmed) return trimmed
          }
        }
      }
    } catch (error) {
      // 继续尝试后续备选凭据来源。
      reportMemoryUnexpectedFallback(`readMemoryBailianKey record fallback (${id})`, error, 'credential')
    }
  }
  const launchKey = readLaunchEnv?.('DASHSCOPE_API_KEY')?.trim()
  if (launchKey) return launchKey
  const envKey = env.DASHSCOPE_API_KEY?.trim()
  return envKey ? envKey : undefined
}

/** 单次召回动态解析出的记忆嵌入路由契约。 */
export type ResolvedMemoryEmbedding =
  | { readonly mode: 'lexical' }
  | {
    readonly mode: 'local'
    readonly provider?: 'builtin-local' | 'endpoint'
    readonly fingerprint: string
    readonly embedBatch: (texts: readonly string[], signal: AbortSignal) => Promise<number[][]>
  }
  | {
    readonly mode: 'bailian'
    readonly region: MemoryBailianRegion
    readonly fingerprint: string
    readonly hasAnyAuthorizedScope: boolean
    readonly isScopeAuthorized: (scope: MemoryScope) => boolean
    readonly embedBatch: (
      texts: readonly string[],
      scopes: readonly MemoryScope[],
      purpose: 'candidates' | 'query',
      signal: AbortSignal,
    ) => Promise<number[][]>
  }
  | {
    readonly mode: 'remote'
    readonly fingerprint: string
    readonly hasAnyAuthorizedScope: boolean
    readonly isScopeAuthorized: (scope: MemoryScope) => boolean
    readonly embedBatch: (
      texts: readonly string[],
      scopes: readonly MemoryScope[],
      purpose: 'candidates' | 'query',
      signal: AbortSignal,
    ) => Promise<number[][]>
  }

type VolatileOrValue<T> = T | { readonly get: () => T }

/** 动态嵌入解析器接收的配置输入，支持 Cordis `.volatile()` 包装。 */
export interface MemoryLiveEmbeddingOptions {
  /** 兼容旧版静态嵌入配置。 */
  readonly embedding?: MemoryEmbeddingConfig
  /** 热更新模式选择（缺省且无旧版 `embedding` 时优先 `'builtin-local'`，本地 ONNX 资源不可用时透明降级为 `'lexical'`）。 */
  readonly embeddingMode?: VolatileOrValue<MemoryEmbeddingMode | undefined>
  /** 热更新本机环回嵌入配置。 */
  readonly localEmbedding?: VolatileOrValue<Partial<MemoryLocalEmbeddingSettings> | undefined>
  /** 热更新百炼云端嵌入与三域授权配置。 */
  readonly bailianEmbedding?: VolatileOrValue<Partial<MemoryBailianEmbeddingSettings> | undefined>
  /** 热更新通用 OpenAI 兼容远端嵌入与三域授权配置。 */
  readonly remoteEmbedding?: VolatileOrValue<Partial<MemoryRemoteEmbeddingSettings> | undefined>
}

function unwrapVolatile<T>(input: VolatileOrValue<T> | undefined): T | undefined {
  if (input !== undefined && typeof input === 'object' && input !== null && 'get' in input && typeof input.get === 'function') {
    return input.get()
  }
  return input as T | undefined
}

/**
 * 在插件启动与 `internal/config` 热更新时同步校验记忆嵌入配置，配置残缺或越界时立即抛出明确错误。
 * @param options - 当前插件配置快照或 `.volatile()` 句柄。
 */
export function validateMemoryEmbeddingOptions(options: MemoryLiveEmbeddingOptions): void {
  if (options.embedding !== undefined) {
    const dims = options.embedding.dimensions
    if (dims !== undefined && (!Number.isInteger(dims) || dims < 1 || dims > 8192)) {
      throw new Error('memory: invalid embedding dimensions')
    }
    const baseUrl = options.embedding.baseUrl?.trim() ?? ''
    if (baseUrl !== '') {
      resolveEmbeddingsEndpoint(baseUrl)
    }
  }
  const rawMode = unwrapVolatile(options.embeddingMode)
  if (rawMode !== undefined && !(MEMORY_EMBEDDING_MODES as readonly string[]).includes(rawMode)) {
    throw new Error('memory: 未知的 embeddingMode。')
  }
  const rawLocal = unwrapVolatile(options.localEmbedding)
  const hasLocalFields = rawLocal !== undefined
    && (rawLocal.endpoint !== undefined || rawLocal.model !== undefined || rawLocal.dimensions !== undefined)
  const resolvedLocal = hasLocalFields ? resolveLocalMemoryEmbedding(rawLocal) : undefined
  const rawBailian = unwrapVolatile(options.bailianEmbedding)
  if (rawBailian !== undefined) {
    resolveBailianMemoryEmbedding(rawBailian)
  }
  const rawRemote = unwrapVolatile(options.remoteEmbedding)
  const hasRemoteFields = rawRemote !== undefined
    && (rawRemote.endpoint !== undefined || rawRemote.model !== undefined || rawRemote.dimensions !== undefined)
  const resolvedRemote = hasRemoteFields ? resolveRemoteMemoryEmbedding(rawRemote) : undefined
  if (rawMode === 'local' && resolvedLocal === undefined) {
    throw new Error('memory: 本机词向量模式需要同时配置环回 endpoint 与 model。')
  }
  if (rawMode === 'remote' && resolvedRemote === undefined) {
    throw new Error('memory: 远端词向量模式需要同时配置合法 endpoint 与 model。')
  }
}

/**
 * 创建支持热切换、零重启与请求前二次校验的记忆嵌入路由解析器。
 * @param options - 含 `.volatile()` 配置句柄或旧版 `embedding` 的配置对象。
 * @param deps - Host 凭据读取与工作区注册校验回调。
 * @returns 每次召回按最新配置实时求值的嵌入路由函数。
 */
export function createMemoryEmbeddingResolver(
  options: MemoryLiveEmbeddingOptions,
  deps: {
    readonly isWorkspaceRegistered: (workspaceId: string) => boolean
    readonly readBailianKey: () => Promise<string | undefined>
    readonly readRemoteKey?: (settings: Pick<MemoryRemoteEmbeddingSettings, 'apiKey' | 'apiKeyEnv'>) => Promise<string | undefined>
    readonly localOnnx?: LocalOnnxEmbeddingService
  },
): () => ResolvedMemoryEmbedding {
  validateMemoryEmbeddingOptions(options)

  const resolveLegacy = (): EmbeddingConfig | undefined => {
    const legacy = options.embedding
    if (legacy === undefined) return undefined
    const baseUrl = legacy.baseUrl?.trim() ?? ''
    const model = legacy.model?.trim() ?? ''
    if (baseUrl === '' || model === '') return undefined
    const apiKey = legacy.apiKey?.trim()
    return {
      baseUrl,
      model,
      ...pickDefined({
        apiKey: apiKey && apiKey.length > 0 ? apiKey : undefined,
        dimensions: legacy.dimensions,
      }),
    }
  }

  const checkEmbeddingScope = (
    settings: Pick<MemoryBailianEmbeddingSettings, 'authorizeGlobal' | 'authorizeSession' | 'workspaceIds'>,
    scope: MemoryScope,
  ): boolean => {
    if (scope.kind === 'global') return settings.authorizeGlobal
    if (scope.kind === 'session') return settings.authorizeSession
    return settings.workspaceIds.includes(scope.workspaceId) && deps.isWorkspaceRegistered(scope.workspaceId)
  }

  const isAuthorizedFor = (
    settings: Pick<MemoryBailianEmbeddingSettings, 'authorizeGlobal' | 'authorizeSession' | 'workspaceIds'>,
    scopes: readonly MemoryScope[],
    purpose: 'candidates' | 'query',
    offset: number,
    batchLimit: number,
  ): boolean => {
    const relevant = purpose === 'candidates' ? scopes.slice(offset, offset + batchLimit) : scopes
    if (relevant.length === 0) return false
    return purpose === 'candidates'
      ? relevant.every(scope => checkEmbeddingScope(settings, scope))
      : relevant.some(scope => checkEmbeddingScope(settings, scope))
  }

  const resolveBuiltinLocal = (): ResolvedMemoryEmbedding => {
    const localOnnx = deps.localOnnx
    if (localOnnx === undefined || !localOnnx.isAvailable()) return { mode: 'lexical' }
    return {
      mode: 'local',
      provider: 'builtin-local',
      fingerprint: localOnnx.fingerprint,
      embedBatch: async (texts, signal) => {
        signal.throwIfAborted()
        const liveMode = unwrapVolatile(options.embeddingMode)
        if ((liveMode !== undefined && liveMode !== 'builtin-local') || !localOnnx.isAvailable()) {
          throw new Error('local-onnx-unavailable')
        }
        const res = await localOnnx.embedTexts(texts, signal)
        if (res.vectors === null) throw new Error(res.reason ?? 'local-onnx-unavailable')
        return res.vectors
      },
    }
  }

  return (): ResolvedMemoryEmbedding => {
    const rawMode = unwrapVolatile(options.embeddingMode)
    if (rawMode === 'lexical') {
      return { mode: 'lexical' }
    }
    if (rawMode === 'builtin-local') {
      return resolveBuiltinLocal()
    }
    if (rawMode === 'local') {
      const rawLocal = unwrapVolatile(options.localEmbedding)
      if (rawLocal === undefined) return { mode: 'lexical' }
      const local = resolveLocalMemoryEmbedding(rawLocal)
      return {
        mode: 'local',
        provider: 'endpoint',
        fingerprint: `local|${local.endpoint}|${local.model}|${local.dimensions ?? 'default'}`,
        embedBatch: async (texts, signal) => {
          signal.throwIfAborted()
          const liveRawLocal = unwrapVolatile(options.localEmbedding)
          if (unwrapVolatile(options.embeddingMode) !== 'local' || liveRawLocal === undefined) {
            throw new Error('embedding-mode-changed')
          }
          const liveLocal = resolveLocalMemoryEmbedding(liveRawLocal)
          if (liveLocal.endpoint !== local.endpoint || liveLocal.model !== local.model || liveLocal.dimensions !== local.dimensions) {
            throw new Error('embedding-config-changed')
          }
          const res = await embedTextsDetailed(
            { baseUrl: local.endpoint, model: local.model, ...pickDefined({ dimensions: local.dimensions }) },
            texts,
            signal,
          )
          if (res.vectors === null) throw new Error(res.reason ?? 'embedding-failed')
          return res.vectors
        },
      }
    }
    if (rawMode === 'bailian' || rawMode === 'remote') {
      const resolved = rawMode === 'bailian'
        ? { kind: 'bailian' as const, cfg: resolveBailianMemoryEmbedding(unwrapVolatile(options.bailianEmbedding)) }
        : (() => {
          const rawRemote = unwrapVolatile(options.remoteEmbedding)
          return rawRemote === undefined ? undefined : { kind: 'remote' as const, cfg: resolveRemoteMemoryEmbedding(rawRemote) }
        })()
      if (resolved === undefined) return { mode: 'lexical' }
      const scopeSettings = resolved.cfg
      const hasAnyAuthorizedScope = scopeSettings.authorizeGlobal
        || scopeSettings.authorizeSession
        || scopeSettings.workspaceIds.some(wsId => deps.isWorkspaceRegistered(wsId))
      const fingerprint = resolved.kind === 'bailian'
        ? `bailian|${resolved.cfg.region}|${resolved.cfg.model}`
        : `remote|${resolved.cfg.endpoint}|${resolved.cfg.model}|${resolved.cfg.dimensions ?? 'default'}`
      const batchLimit = resolved.kind === 'bailian' && resolved.cfg.model === 'text-embedding-v4'
        ? BAILIAN_V4_BATCH_LIMIT
        : EMBEDDING_BATCH_LIMIT
      const common = {
        fingerprint,
        hasAnyAuthorizedScope,
        isScopeAuthorized: (scope: MemoryScope) => checkEmbeddingScope(scopeSettings, scope),
        embedBatch: async (
          texts: readonly string[],
          scopes: readonly MemoryScope[],
          purpose: 'candidates' | 'query',
          signal: AbortSignal,
        ): Promise<number[][]> => {
          signal.throwIfAborted()
          if (texts.length === 0) return []
          const allVectors: number[][] = []
          for (let offset = 0; offset < texts.length; offset += batchLimit) {
            signal.throwIfAborted()
            const liveMode = unwrapVolatile(options.embeddingMode)
            let liveScopeSettings: Pick<MemoryBailianEmbeddingSettings, 'authorizeGlobal' | 'authorizeSession' | 'workspaceIds'>
            let cfg: EmbeddingConfig
            if (resolved.kind === 'bailian') {
              const apiKey = await deps.readBailianKey()
              signal.throwIfAborted()
              const liveBailian = resolveBailianMemoryEmbedding(unwrapVolatile(options.bailianEmbedding))
              if (liveMode !== 'bailian' || liveBailian.region !== resolved.cfg.region || liveBailian.model !== resolved.cfg.model) {
                throw new Error('bailian-config-changed')
              }
              liveScopeSettings = liveBailian
              if (!isAuthorizedFor(liveScopeSettings, scopes, purpose, offset, batchLimit)) {
                throw new Error('bailian-scope-revoked')
              }
              if (!apiKey) throw new Error('missing-bailian-key')
              cfg = {
                baseUrl: resolved.cfg.region === 'singapore' ? BAILIAN_SINGAPORE_EMBEDDINGS_URL : BAILIAN_BEIJING_EMBEDDINGS_URL,
                model: resolved.cfg.model,
                apiKey,
              }
            } else {
              const liveRawRemote = unwrapVolatile(options.remoteEmbedding)
              if (liveMode !== 'remote' || liveRawRemote === undefined) throw new Error('remote-config-changed')
              const liveRemote = resolveRemoteMemoryEmbedding(liveRawRemote)
              if (
                liveRemote.endpoint !== resolved.cfg.endpoint
                || liveRemote.model !== resolved.cfg.model
                || liveRemote.dimensions !== resolved.cfg.dimensions
              ) {
                throw new Error('remote-config-changed')
              }
              liveScopeSettings = liveRemote
              if (!isAuthorizedFor(liveScopeSettings, scopes, purpose, offset, batchLimit)) {
                throw new Error('remote-scope-revoked')
              }
              const apiKey = deps.readRemoteKey !== undefined ? await deps.readRemoteKey(liveRemote) : liveRemote.apiKey
              signal.throwIfAborted()
              cfg = {
                baseUrl: liveRemote.endpoint,
                model: liveRemote.model,
                ...pickDefined({
                  apiKey: apiKey && apiKey.length > 0 ? apiKey : undefined,
                  dimensions: liveRemote.dimensions,
                }),
              }
            }
            const res = await embedTextsDetailed(cfg, texts.slice(offset, offset + batchLimit), signal)
            if (res.vectors === null) throw new Error(res.reason ?? 'embedding-failed')
            allVectors.push(...res.vectors)
          }
          return allVectors
        },
      }
      return resolved.kind === 'bailian'
        ? { mode: 'bailian', region: resolved.cfg.region, ...common }
        : { mode: 'remote', ...common }
    }

    const legacy = resolveLegacy()
    if (legacy !== undefined) {
      const fingerprint = `${legacy.baseUrl}|${legacy.model}|${legacy.dimensions ?? 'default'}`
      return {
        mode: 'local',
        provider: 'endpoint',
        fingerprint,
        embedBatch: async (texts, signal) => {
          const res = await embedTextsDetailed(legacy, texts, signal)
          if (res.vectors === null) throw new Error(res.reason ?? 'embedding-failed')
          return res.vectors
        },
      }
    }
    return resolveBuiltinLocal()
  }
}

/**
 * 复用Mneme的OpenAI兼容嵌入适配；仅在明确调用时发出一次请求。
 * @param config - 指定的地址/模型及可选认证；不得来自模型工具参数。
 * @param text - 本次获准发送的正文，最多8000字符，超限拒绝而不截断。
 * @param signal - 调用方取消；取消向上传播，不变成关键词降级。
 * @returns 有限数向量或不含正文/凭据的失败类别；未配置时不请求。
 */
function isFiniteVector(value: unknown): value is readonly number[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
}

async function requestEmbeddingsRaw(
  config: EmbeddingConfig,
  input: readonly string[],
  expectedCount: number,
  tag: string,
  signal?: AbortSignal,
): Promise<{ readonly vectors: number[][] | null; readonly reason: string | null }> {
  signal?.throwIfAborted()
  const url = resolveEmbeddingsEndpoint(config.baseUrl)
  if (!url) return { vectors: null, reason: 'config-incomplete:baseUrl' }
  if (!config.model.trim()) return { vectors: null, reason: 'config-incomplete:model' }
  if (config.dimensions !== undefined && (!Number.isInteger(config.dimensions) || config.dimensions < 1 || config.dimensions > 8192)) {
    return { vectors: null, reason: 'config-invalid:dimensions' }
  }
  const timeout = AbortSignal.timeout(15_000)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        input: [...input],
        ...pickDefined({ dimensions: config.dimensions }),
      }),
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
  } catch {
    signal?.throwIfAborted()
    return { vectors: null, reason: timeout.aborted ? 'request-failed:timeout' : 'request-failed:network' }
  }
  const cancelBody = (phase: string) => {
    void response.body?.cancel().catch((error: unknown) => {
      reportMemoryUnexpectedFallback(`${tag} ${phase} body cancel`, error, 'stream-cancel')
    })
  }
  if (signal?.aborted) {
    cancelBody('abort')
    signal.throwIfAborted()
  }
  if (!response.ok) {
    cancelBody('error response')
    return { vectors: null, reason: `http-${String(response.status)}` }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    signal?.throwIfAborted()
    return { vectors: null, reason: timeout.aborted ? 'request-failed:timeout' : 'response-not-json' }
  }
  signal?.throwIfAborted()
  const data = isPlainRecord(body) ? body['data'] : undefined
  if (!Array.isArray(data) || (expectedCount > 1 && data.length !== expectedCount)) {
    return { vectors: null, reason: 'response-no-vector' }
  }
  const orderedEmbeddings: unknown[] = Array.from({ length: expectedCount })
  if (expectedCount === 1) {
    const first: unknown = data[0]
    orderedEmbeddings[0] = isPlainRecord(first) ? first['embedding'] : undefined
  } else {
    const rawItems: readonly unknown[] = data
    const hasAnyIndex = rawItems.some(item => isPlainRecord(item) && item['index'] !== undefined)
    const seenIndices = new Set<number>()
    for (const [fallbackIdx, item] of rawItems.entries()) {
      if (!isPlainRecord(item) || !('embedding' in item)) return { vectors: null, reason: 'response-no-vector' }
      if (hasAnyIndex) {
        const idx = item['index']
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= expectedCount || seenIndices.has(idx)) {
          return { vectors: null, reason: 'response-no-vector' }
        }
        seenIndices.add(idx)
        orderedEmbeddings[idx] = item['embedding']
      } else {
        orderedEmbeddings[fallbackIdx] = item['embedding']
      }
    }
  }
  const vectors: number[][] = []
  let batchDimension: number | undefined
  for (const candidate of orderedEmbeddings) {
    if (!isFiniteVector(candidate)) return { vectors: null, reason: 'response-no-vector' }
    if (config.dimensions !== undefined && candidate.length !== config.dimensions) {
      return { vectors: null, reason: 'dimension-mismatch' }
    }
    if (batchDimension === undefined) batchDimension = candidate.length
    else if (candidate.length !== batchDimension) return { vectors: null, reason: 'dimension-mismatch' }
    vectors.push([...candidate])
  }
  return { vectors, reason: null }
}

/**
 * 向 OpenAI 兼容 `/embeddings` 一次发送最多 16 条 `input: string[]`，按 `index` 排序回填并逐条核对维度与有限数。
 * @param config - 显式配置的端点、模型与可选维度/密钥。
 * @param texts - 本批待嵌入的正文数组（1–16 条，每条不超过 8000 字符）。
 * @param signal - 调用方取消信号；取消向上抛出而不降级。
 * @returns 与输入顺序一一对应的向量数组，或不含私密正文的失败原因。
 */
export async function embedTextsDetailed(
  config: EmbeddingConfig,
  texts: readonly string[],
  signal?: AbortSignal,
): Promise<BatchEmbeddingResult> {
  signal?.throwIfAborted()
  if (texts.length === 0) return { vectors: [], reason: null }
  if (texts.length > EMBEDDING_BATCH_LIMIT) return { vectors: null, reason: 'batch-too-large' }
  for (const text of texts) {
    if (!text.trim()) return { vectors: null, reason: 'empty-text' }
    if (text.length > 8000) return { vectors: null, reason: 'input-too-long' }
  }
  return requestEmbeddingsRaw(config, texts, texts.length, 'embedTexts', signal)
}
