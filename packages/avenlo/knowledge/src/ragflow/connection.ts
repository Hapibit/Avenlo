import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { normalizeRagflowEndpoint, type RagflowApi, type RagflowDataset } from './api.ts'

/** Default Bailian embedding model identifier provisioned on private RAGFlow datasets. */
export const BAILIAN_EMBEDDING_MODEL = 'text-embedding-v4@Tongyi-Qianwen'

const digest = (input: string) => createHash('sha256').update(input).digest('hex')
const keyForEndpoint = (endpoint: string) => credentialKey('avenlo-knowledge', `ragflow-${digest(endpoint).slice(0, 24)}`)

/**
 * Read the RAGFlow API key bound to `endpoint` from Host credentials or matching environment fallback.
 * @param ctx - Host plugin context.
 * @param endpoint - Normalized RAGFlow endpoint URL.
 * @returns Trimmed API key, or `undefined` when unconfigured.
 */
export async function readRagflowKey(ctx: Context, endpoint: string): Promise<string | undefined> {
  const record = await ctx.get('credentials')?.readRecord(keyForEndpoint(endpoint))
  if (record?.kind === 'api-key' && record.key?.trim()) return record.key.trim()
  const environmentEndpoint = process.env.RAGFLOW_BASE_URL
  if (environmentEndpoint === undefined) return undefined
  try {
    return normalizeRagflowEndpoint(environmentEndpoint) === endpoint ? process.env.RAGFLOW_API_KEY?.trim() || undefined : undefined
  } catch (_error) {
    return undefined
  }
}

/**
 * Save a validated RAGFlow API key for `endpoint` in the Host credential store.
 * @param ctx - Host plugin context.
 * @param endpoint - External RAGFlow endpoint URL.
 * @param key - API key string to persist.
 * @param signal - Request cancellation signal.
 * @returns True when the credential store is mounted and accepted the write.
 */
export async function saveRagflowKey(ctx: Context, endpoint: string, key: string, signal: AbortSignal): Promise<boolean> {
  const target = normalizeRagflowEndpoint(endpoint)
  const value = key.trim()
  if (!value || value.length > 4096 || /[^!-~]/u.test(value)) throw new Error('knowledge: 请提供有效的 RAGFlow API 密钥。')
  const service = ctx.get('credentials')
  if (service === undefined) return false
  await service.modifyRecord(keyForEndpoint(target), () => {
    signal.throwIfAborted()
    return Promise.resolve({ kind: 'api-key', key: value })
  })
  return true
}

/**
 * Serialize document submission by service, dataset and name within this Host installation.
 * @param endpoint - Normalized RAGFlow service endpoint.
 * @param identity - Scoped lock identity string.
 * @param signal - Cancellation signal while waiting on the file lock.
 * @param run - Critical section callback.
 * @returns Value resolved by `run`.
 */
export async function withRagflowLock<T>(
  endpoint: string, identity: string, signal: AbortSignal, run: () => Promise<T>,
): Promise<T> {
  const directory = dshHomePath('avenlo', 'knowledge', 'ragflow-locks')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return withFileLock(dshHomePath('avenlo', 'knowledge', 'ragflow-locks', digest(`${endpoint}\n${identity}`)),
    run, { signal, waitMs: 120_000 })
}

/**
 * Verify that a dataset exists and is privately owned (`permission === 'me'`).
 * @param dataset - Candidate dataset metadata from RAGFlow.
 * @returns Verified private dataset descriptor.
 */
export function ensurePrivate(dataset: RagflowDataset | undefined): RagflowDataset {
  if (dataset === undefined || dataset.permission !== 'me') {
    throw new Error('knowledge: 找不到此 RAGFlow 数据集，或当前 API 密钥无权访问专属私有数据集。')
  }
  return dataset
}

/**
 * Create or recover the dataset requested by the owner for this registered workspace.
 * @param api - Authenticated RAGFlow API client.
 * @param workspaceId - Registered workspace identity.
 * @param signal - Request cancellation signal.
 * @param validate - Callback verifying live workspace ownership.
 * @returns Private RAGFlow dataset identifier.
 */
export async function provisionRagflowDataset(
  api: RagflowApi, workspaceId: string, signal: AbortSignal, validate: () => Promise<void>,
): Promise<string> {
  const name = `avenlo-${digest(workspaceId).slice(0, 24)}`
  await validate()
  const existing = await api.findDatasets(name, signal)
  await validate()
  if (existing.length > 1) throw new Error('knowledge: RAGFlow 中存在多个同名数据集，请手动选择工作区数据集 ID。')
  const dataset = existing[0] ?? await api.createDataset({ name, embeddingModel: BAILIAN_EMBEDDING_MODEL }, signal)
  await validate()
  if (dataset.name !== name) throw new Error('knowledge: 工作区数据集名称已有冲突，请核对 RAGFlow 后再绑定。')
  return ensurePrivate(dataset).id
}
