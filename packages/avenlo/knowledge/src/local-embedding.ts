/** Optional workspace knowledge embeddings from an explicitly configured local endpoint. */

import { cancelKnowledgeStream } from './events.ts'

/** Explicit Host-side embedding provider. */
export interface KnowledgeEmbeddingProvider {
  readonly modelKey: string
  /** Limit document inputs to the dedicated knowledge directory. */
  readonly documentScope?: 'knowledge-directory'
  embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly (readonly number[])[]>
}

/** Configuration for explicitly opted-in local embedding. */
export interface LocalEmbeddingConfig {
  readonly endpoint: string
  readonly model: string
}

/**
 * Validate the embedding settings before a profile write or provider creation.
 * @param config - Local OpenAI-compatible embeddings endpoint and model.
 * @returns The normalized loopback endpoint and model identifier.
 */
export function resolveLocalEmbeddingConfig(config: LocalEmbeddingConfig): LocalEmbeddingConfig {
  const input = config.endpoint.trim()
  const error = 'knowledge: 词向量地址必须是无凭据、查询参数和片段的本机环回 HTTP(S) 地址。'
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
  if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n]/u.test(input)) throw new Error(error)
  const endpoint = URL.parse(input)
  if (endpoint === null || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)) throw new Error(error)
  const model = config.model.trim()
  if (model.length === 0) throw new Error('knowledge: 词向量模型名称不能为空。')
  return { endpoint: endpoint.href, model }
}

/**
 * Bind an explicitly configured, loopback-only embeddings endpoint.
 * @param config - Local OpenAI-compatible embeddings endpoint and model.
 * @returns A provider that sends no credentials and follows no redirects.
 */
export function createLocalEmbeddingProvider(config: LocalEmbeddingConfig): KnowledgeEmbeddingProvider {
  const { endpoint, model } = resolveLocalEmbeddingConfig(config)

  return {
    modelKey: JSON.stringify([endpoint, model]),
    async embed(texts, signal) {
      const timeout = AbortSignal.timeout(10_000)
      const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: texts }),
        signal: requestSignal,
      })
      if (!response.ok) {
        cancelKnowledgeStream(response.body, 'local-embedding-body-cancel', requestSignal)
        throw new Error(`knowledge: 本地词向量服务返回 HTTP ${response.status}。`)
      }
      const content: unknown = await response.json()
      if (content === null || typeof content !== 'object' || !('data' in content) || !Array.isArray(content.data)
        || content.data.length !== texts.length) throw new Error('knowledge: 本地词向量响应数量不匹配。')
      const vectors: number[][] = Array.from({ length: texts.length }, () => [])
      const rows: readonly unknown[] = content.data
      for (const row of rows) {
        if (row === null || typeof row !== 'object' || !('index' in row) || !('embedding' in row)
          || typeof row.index !== 'number' || !Number.isInteger(row.index) || row.index < 0 || row.index >= texts.length
          || !isKnowledgeVector(row.embedding) || (vectors[row.index]?.length ?? 0) > 0) {
          throw new Error('knowledge: 本地词向量响应格式错误。')
        }
        vectors[row.index] = row.embedding
      }
      return vectors
    },
  }
}

/**
 * Check that a vector can safely be stored and compared as float32.
 * @param value - Candidate embedding.
 * @returns Whether it is a finite, bounded vector.
 */
export function isKnowledgeVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 4096
    && value.every((item: unknown) => typeof item === 'number' && Number.isFinite(Math.fround(item)))
}
