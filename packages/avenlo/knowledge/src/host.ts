import { isAbsolute } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { createBailianEmbeddingProvider, readBailianEmbeddingKey } from './bailian-embedding.ts'
import { createLocalEmbeddingProvider, resolveLocalEmbeddingConfig } from './local-embedding.ts'
import type { KnowledgeEmbeddingProvider, LocalEmbeddingConfig } from './local-embedding.ts'
import { resolveEffectiveLocalPdfOcr } from './local-pdf-ocr.ts'
import { createBailianRerankProvider, createLocalRerankProvider, resolveLocalRerankConfig } from './rerank.ts'
import type { KnowledgeRerankProvider } from './rerank.ts'
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_INDEXED_FILES } from './access.ts'
import {
  BAILIAN_EMBEDDING_MODELS,
  BAILIAN_EMBEDDING_REGIONS,
  BAILIAN_RERANK_MODELS,
  KNOWLEDGE_HOST_EMBEDDING_MODES,
  KNOWLEDGE_RERANK_MODES,
} from './types.ts'
import type {
  BailianEmbeddingSettings,
  BailianRerankSettings,
  KnowledgeLocalPdfOcrStatus,
  KnowledgePdfOcr,
  KnowledgeStoreLimits,
  LocalRerankSettings,
} from './types.ts'
import { getWorkspaceDirectoryPath } from './workspace.ts'

// Schemastery objects default to {}; absence must leave the entire optional pair unset.
const localEmbeddingConfig = z.object({
  endpoint: z.string(),
  model: z.string().pattern(/\S/u),
}).extra('default', undefined).volatile()

const localRerankConfig = z.object({
  endpoint: z.string(),
  model: z.string().pattern(/\S/u),
}).extra('default', undefined).volatile()

const localPdfOcrConfig = z.object({
  runtimeDirectory: z.string(),
  modelDirectory: z.string(),
}).extra('default', undefined).volatile()

const embeddingMode = z.union([...KNOWLEDGE_HOST_EMBEDDING_MODES]).volatile()
const bailianEmbeddingConfig = z.object({
  region: z.union([...BAILIAN_EMBEDDING_REGIONS]).required(),
  model: z.union([...BAILIAN_EMBEDDING_MODELS]).required(),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).required(),
}).extra('default', undefined).volatile()

const rerankMode = z.union([...KNOWLEDGE_RERANK_MODES]).volatile()
const bailianRerankConfig = z.object({
  region: z.union([...BAILIAN_EMBEDDING_REGIONS]).required(),
  model: z.union([...BAILIAN_RERANK_MODELS]).required(),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).required(),
}).extra('default', undefined).volatile()

/** Validated configuration for workspace knowledge. */
export interface Config extends KnowledgeStoreLimits {
  /** Explicit choice (`'builtin-local'` reuses shared offline ONNX); absence prefers custom local then shared ONNX. */
  readonly embeddingMode?: ReturnType<typeof embeddingMode> | typeof KNOWLEDGE_HOST_EMBEDDING_MODES[number]
  /** Regional model and explicit set of registered workspaces that may send document text. */
  readonly bailianEmbedding?: ReturnType<typeof bailianEmbeddingConfig> | BailianEmbeddingSettings
  /** Explicit opt-in to a local embeddings service. Unset uses lexical retrieval. */
  readonly localEmbedding?: ReturnType<typeof localEmbeddingConfig> | Partial<LocalEmbeddingConfig>
  /** Optional cross-encoder rerank mode (`'off'` by default). */
  readonly rerankMode?: ReturnType<typeof rerankMode> | typeof KNOWLEDGE_RERANK_MODES[number]
  /** Explicit opt-in to a loopback local rerank service. */
  readonly localRerank?: ReturnType<typeof localRerankConfig> | Partial<LocalRerankSettings>
  /** Independent regional model and workspace consent for Bailian reranking. */
  readonly bailianRerank?: ReturnType<typeof bailianRerankConfig> | BailianRerankSettings
  /** Absolute paths to the explicitly provisioned local OCR runtime and model directory. */
  readonly localPdfOcr?: ReturnType<typeof localPdfOcrConfig>
    | { readonly get: () => { readonly runtimeDirectory?: string; readonly modelDirectory?: string } | undefined }
    | {
      readonly runtimeDirectory?: string
      readonly modelDirectory?: string
    }
}

const createKnowledgeConfigSchema = (defaultMaxFiles: number) => z.object({
  maxFileBytes: z.number().step(1).min(1_024).max(100 * 1024 * 1024).default(DEFAULT_MAX_FILE_BYTES),
  chunkTargetChars: z.number().step(1).min(200).max(4_000).default(1_000),
  maxIndexedFiles: z.number().step(1).min(1).max(50_000).default(defaultMaxFiles),
  localEmbedding: localEmbeddingConfig,
  embeddingMode,
  bailianEmbedding: bailianEmbeddingConfig,
  rerankMode,
  localRerank: localRerankConfig,
  bailianRerank: bailianRerankConfig,
  localPdfOcr: localPdfOcrConfig,
})

/**
 * Build the shared settings schema with the capacity of the chosen backend.
 * @param defaultMaxFiles - Default maximum number of indexed files per workspace.
 * @returns Schemastery object schema for workspace knowledge plugins.
 */
export function knowledgeConfig(defaultMaxFiles: number): ReturnType<typeof createKnowledgeConfigSchema> {
  return createKnowledgeConfigSchema(defaultMaxFiles)
}

export const Config = knowledgeConfig(DEFAULT_MAX_INDEXED_FILES)

interface LocalPdfOcrPaths {
  readonly runtimeDirectory: string
  readonly modelDirectory: string
}

interface SharedLocalOnnxEmbedding {
  readonly fingerprint: string
  isAvailable(): boolean
  embedTexts(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly vectors: number[][] | null; readonly reason: string | null }>
}

function getSharedLocalOnnxEmbedding(ctx: Context): SharedLocalOnnxEmbedding | undefined {
  const candidate: unknown = ctx.get('avenloLocalEmbedding' as string)
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (
    !('fingerprint' in candidate) || typeof candidate.fingerprint !== 'string'
    || !('isAvailable' in candidate) || typeof candidate.isAvailable !== 'function'
    || !('embedTexts' in candidate) || typeof candidate.embedTexts !== 'function'
  ) {
    return undefined
  }
  return candidate as SharedLocalOnnxEmbedding
}

function embeddingPair(config: Partial<LocalEmbeddingConfig> | undefined): LocalEmbeddingConfig | undefined {
  const { endpoint, model } = config ?? {}
  if (endpoint === undefined && model === undefined) return undefined
  if (typeof endpoint !== 'string' || typeof model !== 'string') {
    throw new Error('knowledge: 本地词向量配置需要同时提供 endpoint 与 model。')
  }
  return { endpoint, model }
}

function validateLocalPdfOcr(raw: Config['localPdfOcr'] | undefined): LocalPdfOcrPaths | undefined {
  const unwrapped = raw !== undefined && 'get' in raw ? raw.get() : raw
  const { runtimeDirectory, modelDirectory } = unwrapped ?? {}
  if (runtimeDirectory === undefined && modelDirectory === undefined) return undefined
  if (typeof runtimeDirectory !== 'string' || typeof modelDirectory !== 'string'
    || /[\r\n\t\0]/u.test(runtimeDirectory) || /[\r\n\t\0]/u.test(modelDirectory)) {
    throw new Error('knowledge: 本地 PDF OCR 需要同时提供绝对路径的 runtimeDirectory 与 modelDirectory。')
  }
  const runtime = runtimeDirectory.trim()
  const model = modelDirectory.trim()
  if (runtime.length === 0 || model.length === 0 || !isAbsolute(runtime) || !isAbsolute(model)) {
    throw new Error('knowledge: 本地 PDF OCR 需要同时提供绝对路径的 runtimeDirectory 与 modelDirectory。')
  }
  return { runtimeDirectory: runtime, modelDirectory: model }
}

function rerankPair(config: Partial<LocalRerankSettings> | undefined): LocalRerankSettings | undefined {
  const { endpoint, model } = config ?? {}
  if (endpoint === undefined && model === undefined) return undefined
  if (typeof endpoint !== 'string' || typeof model !== 'string') {
    throw new Error('knowledge: 本地精排配置需要同时提供 endpoint 与 model。')
  }
  return { endpoint, model }
}

function validateKnowledgeOptions(config: Config): void {
  const local = embeddingPair(typeof config.localEmbedding === 'object' && 'get' in config.localEmbedding
    ? config.localEmbedding.get() : config.localEmbedding)
  if (local !== undefined) resolveLocalEmbeddingConfig(local)
  const mode = typeof config.embeddingMode === 'object' ? config.embeddingMode.get() : config.embeddingMode
  const bailian = typeof config.bailianEmbedding === 'object' && 'get' in config.bailianEmbedding
    ? config.bailianEmbedding.get() : config.bailianEmbedding
  if (mode === 'local' && local === undefined) throw new Error('knowledge: 本地词向量需要配置接口与模型。')
  if (mode === 'bailian' && bailian === undefined) throw new Error('knowledge: 百炼词向量需要配置地域、模型与工作区范围。')

  const localRerank = rerankPair(typeof config.localRerank === 'object' && 'get' in config.localRerank
    ? config.localRerank.get() : config.localRerank)
  if (localRerank !== undefined) resolveLocalRerankConfig(localRerank)
  const activeRerankMode = typeof config.rerankMode === 'object' ? config.rerankMode.get() : config.rerankMode
  const bailianRerank = typeof config.bailianRerank === 'object' && 'get' in config.bailianRerank
    ? config.bailianRerank.get() : config.bailianRerank
  if (activeRerankMode === 'local' && localRerank === undefined) {
    throw new Error('knowledge: 本地精排需要配置接口与模型。')
  }
  if (activeRerankMode === 'bailian' && bailianRerank === undefined) {
    throw new Error('knowledge: 百炼精排需要配置地域、模型与工作区范围。')
  }
  validateLocalPdfOcr(config.localPdfOcr)
}

/** Live resolvers for embedding, optional rerank, and local PDF OCR bound to a Host config fiber. */
export interface ConfiguredKnowledgeServices {
  /** Resolve the embedding provider for one knowledge workspace. */
  readonly embedding: (workspaceRoot: string, workspaceId?: string) => KnowledgeEmbeddingProvider | undefined
  /** Resolve the optional rerank provider for one knowledge workspace. */
  readonly rerank: (workspaceRoot: string, workspaceId?: string) => KnowledgeRerankProvider | undefined
  /** Resolve the active local PDF OCR provider (custom or bundled). */
  readonly pdfOcr: () => KnowledgePdfOcr | undefined
  /** Resolve active local PDF OCR source and built-in desktop availability. */
  readonly localPdfOcrStatus: () => KnowledgeLocalPdfOcrStatus
}

/**
 * Resolve live OCR, embedding, and optional rerank permissions for local knowledge backends.
 * @param ctx - Host plugin context.
 * @param config - Indexing limits and optional local/Bailian integrations.
 * @param createPdfOcr - Local OCR implementation selected by this plugin entry.
 * @returns Live embedding, rerank, and local PDF OCR resolvers bound to `config`.
 */
export function configuredKnowledgeServices(
  ctx: Context,
  config: Config,
  createPdfOcr: (paths: { runtimeDirectory: string; modelDirectory: string }) => KnowledgePdfOcr,
): ConfiguredKnowledgeServices {
  validateKnowledgeOptions(config)
  const mode = () => typeof config.embeddingMode === 'object' ? config.embeddingMode.get() : config.embeddingMode
  const bailian = () => {
    const settings = config.bailianEmbedding
    return settings !== undefined && 'get' in settings ? settings.get() : settings
  }
  const allowedWorkspace = (workspaceIds: readonly string[], workspaceRoot: string, workspaceId?: string) => {
    const registry = ctx.get('workspaceRegistry')
    return registry !== undefined && workspaceIds.some(id =>
      (workspaceId === undefined || id === workspaceId)
      && getWorkspaceDirectoryPath(registry, registry.get(WorkspaceId(id))) === workspaceRoot)
  }
  let lastLocal: Partial<LocalEmbeddingConfig> | undefined
  let localProvider: KnowledgeEmbeddingProvider | undefined
  let lastBuiltinService: SharedLocalOnnxEmbedding | undefined
  let builtinProvider: KnowledgeEmbeddingProvider | undefined
  const resolveBuiltinLocal = (): KnowledgeEmbeddingProvider | undefined => {
    const shared = getSharedLocalOnnxEmbedding(ctx)
    if (shared === undefined || !shared.isAvailable()) {
      lastBuiltinService = undefined
      builtinProvider = undefined
      return undefined
    }
    if (shared !== lastBuiltinService || builtinProvider === undefined) {
      lastBuiltinService = shared
      builtinProvider = {
        modelKey: shared.fingerprint,
        async embed(texts, signal) {
          if (!shared.isAvailable()) throw new Error('knowledge: 本地内置词向量服务不可用。')
          const result = await shared.embedTexts(texts, signal)
          if (result.vectors === null) {
            throw new Error(`knowledge: 本地内置词向量不可用（${result.reason ?? 'unknown'}）。`)
          }
          return result.vectors
        },
      }
    }
    return builtinProvider
  }
  const embedding = (workspaceRoot: string, workspaceId?: string): KnowledgeEmbeddingProvider | undefined => {
    const selected = mode()
    if (selected === 'lexical') return undefined
    if (selected === 'builtin-local') return resolveBuiltinLocal()
    if (selected === 'bailian') {
      const settings = bailian()
      if (settings === undefined || !allowedWorkspace(settings.workspaceIds, workspaceRoot, workspaceId)) {
        return undefined
      }
      return createBailianEmbeddingProvider(settings, async () => {
        const key = await readBailianEmbeddingKey(ctx.get('credentials'), process.env)
        if (mode() !== 'bailian' || settings !== bailian() || !allowedWorkspace(settings.workspaceIds, workspaceRoot, workspaceId)) {
          throw new Error('knowledge: 百炼词向量设置或工作区授权已变化。')
        }
        return key
      })
    }
    const local = config.localEmbedding
    const current = local !== undefined && 'get' in local ? local.get() : local
    if (current !== lastLocal) {
      const pair = embeddingPair(current)
      localProvider = pair === undefined ? undefined : createLocalEmbeddingProvider(pair)
      lastLocal = current
    }
    return localProvider ?? resolveBuiltinLocal()
  }

  const currentRerankMode = () => typeof config.rerankMode === 'object' ? config.rerankMode.get() : config.rerankMode
  const currentBailianRerank = () => {
    const settings = config.bailianRerank
    return settings !== undefined && 'get' in settings ? settings.get() : settings
  }
  let lastLocalRerank: Partial<LocalRerankSettings> | undefined
  let localRerankProvider: KnowledgeRerankProvider | undefined
  const rerank = (workspaceRoot: string, workspaceId?: string): KnowledgeRerankProvider | undefined => {
    const selected = currentRerankMode() ?? 'off'
    if (selected === 'off') return undefined
    if (selected === 'bailian') {
      const settings = currentBailianRerank()
      if (settings === undefined || !allowedWorkspace(settings.workspaceIds, workspaceRoot, workspaceId)) {
        return undefined
      }
      return createBailianRerankProvider(settings, async () => {
        const key = await readBailianEmbeddingKey(ctx.get('credentials'), process.env)
        if (
          currentRerankMode() !== 'bailian'
          || settings !== currentBailianRerank()
          || !allowedWorkspace(settings.workspaceIds, workspaceRoot, workspaceId)
        ) {
          throw new Error('knowledge: 百炼精排设置或工作区授权已变化。')
        }
        return key
      })
    }
    const local = config.localRerank
    const current = local !== undefined && 'get' in local ? local.get() : local
    if (current !== lastLocalRerank) {
      const pair = rerankPair(current)
      localRerankProvider = pair === undefined ? undefined : createLocalRerankProvider(pair)
      lastLocalRerank = current
    }
    return localRerankProvider
  }

  ctx.on('internal/config', (fiber: Fiber, next) => {
    const raw: unknown = next()
    if (fiber !== ctx.fiber) return raw
    validateKnowledgeOptions(Config(raw as Schemastery.TypeS<typeof Config>))
    return raw
  })
  let cachedOcrPaths: LocalPdfOcrPaths | undefined
  let cachedPdfOcr: KnowledgePdfOcr | undefined
  const pdfOcr = (): KnowledgePdfOcr | undefined => {
    const resolved = resolveEffectiveLocalPdfOcr(validateLocalPdfOcr(config.localPdfOcr)).paths
    if (resolved === undefined) {
      cachedOcrPaths = undefined
      cachedPdfOcr = undefined
      return undefined
    }
    if (cachedPdfOcr === undefined
      || cachedOcrPaths?.runtimeDirectory !== resolved.runtimeDirectory
      || cachedOcrPaths.modelDirectory !== resolved.modelDirectory) {
      cachedPdfOcr = createPdfOcr(resolved)
      cachedOcrPaths = resolved
    }
    return cachedPdfOcr
  }
  const localPdfOcrStatus = (): KnowledgeLocalPdfOcrStatus => {
    const effective = resolveEffectiveLocalPdfOcr(validateLocalPdfOcr(config.localPdfOcr))
    return { source: effective.source, bundledAvailable: effective.bundledAvailable }
  }
  return { embedding, rerank, pdfOcr, localPdfOcrStatus }
}
