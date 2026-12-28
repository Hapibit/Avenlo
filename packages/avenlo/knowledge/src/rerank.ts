/**
 * Optional local loopback and Alibaba Bailian cross-encoder rerank providers for workspace retrieval.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/rerank
 */

import { cancelKnowledgeStream } from './events.ts'
import { isPlainRecord } from './shared/utils.ts'
import {
  BAILIAN_EMBEDDING_REGIONS,
  BAILIAN_RERANK_MODELS,
  type BailianRerankSettings,
  type LocalRerankSettings,
} from './types.ts'

/** Hard per-request timeout budget in milliseconds for optional reranking before falling back to RRF. */
export const RERANK_TIMEOUT_MS = 3_500

const MAX_RERANK_DOC_CHARS = 2_000

const COMPATIBLE_ENDPOINTS: Record<BailianRerankSettings['region'], string> = {
  beijing: 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks',
  singapore: 'https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks',
}

const NATIVE_ENDPOINTS: Record<BailianRerankSettings['region'], string> = {
  beijing: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
  singapore: 'https://dashscope-intl.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
}

/** Relevance score assigned by a rerank model to one zero-based input candidate index. */
export interface KnowledgeRerankScore {
  /** Zero-based index into the candidate documents array supplied to `rerank`. */
  readonly index: number
  /** Model relevance score (finite number). */
  readonly relevanceScore: number
}

/** Host-side optional reranker invoked over bounded RRF candidates. */
export interface KnowledgeRerankProvider {
  /** Stable cache/diagnostic identifier for the configured rerank endpoint and model. */
  readonly modelKey: string
  /** Restricts outbound candidate excerpts to `.avenlo/knowledge/` when set. */
  readonly documentScope?: 'knowledge-directory'
  /**
   * Score candidate documents against `query` within the bounded timeout budget.
   * @param query - Trimmed search query text.
   * @param documents - Bounded candidate passages ordered by initial rank.
   * @param topN - Maximum scored items requested from the rerank endpoint.
   * @param signal - Caller cancellation signal composed with the 3.5-second rerank timeout.
   * @returns Validated candidate relevance scores.
   */
  rerank(
    query: string,
    documents: readonly string[],
    topN: number,
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeRerankScore[]>
}

function clampRerankDocument(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_RERANK_DOC_CHARS) return trimmed
  let end = MAX_RERANK_DOC_CHARS
  const code = trimmed.charCodeAt(end)
  if (code >= 0xdc00 && code <= 0xdfff) end -= 1
  return trimmed.slice(0, end)
}

function parseRerankResults(rows: unknown, docCount: number, errorMessage: string): readonly KnowledgeRerankScore[] {
  if (!Array.isArray(rows) || rows.length > docCount) {
    throw new Error(errorMessage)
  }
  const rowList: readonly unknown[] = rows
  const seen = new Set<number>()
  const parsed: KnowledgeRerankScore[] = []
  for (const row of rowList) {
    if (!isPlainRecord(row)) {
      throw new Error(errorMessage)
    }
    const index = row.index
    const rawScore = row.relevance_score ?? row.score
    if (
      typeof index !== 'number'
      || !Number.isInteger(index)
      || index < 0
      || index >= docCount
      || seen.has(index)
      || typeof rawScore !== 'number'
      || !Number.isFinite(rawScore)
    ) {
      throw new Error(errorMessage)
    }
    seen.add(index)
    parsed.push({ index, relevanceScore: rawScore })
  }
  return parsed
}

/**
 * Validate local rerank settings before persisting profile changes or instantiating a provider.
 * @param config - Local loopback rerank endpoint and model identifier.
 * @returns Normalized loopback endpoint URL and trimmed model name.
 */
export function resolveLocalRerankConfig(config: LocalRerankSettings): LocalRerankSettings {
  const input = config.endpoint.trim()
  const invalidEndpoint = 'knowledge: 精排接口地址必须是无凭据、查询参数和片段的本机环回 HTTP(S) 地址。'
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
  if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n]/u.test(input)) {
    throw new Error(invalidEndpoint)
  }
  const endpoint = URL.parse(input)
  if (endpoint === null || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)) {
    throw new Error(invalidEndpoint)
  }
  const model = config.model.trim()
  if (model.length === 0) {
    throw new Error('knowledge: 精排模型名称不能为空。')
  }
  return { endpoint: endpoint.href, model }
}

/**
 * Create a loopback-only local rerank provider with `redirect: 'error'` and a 3.5-second timeout.
 * @param config - Validated local loopback rerank endpoint and model name.
 * @returns Host rerank provider sending no credentials and following no redirects.
 */
export function createLocalRerankProvider(config: LocalRerankSettings): KnowledgeRerankProvider {
  const { endpoint, model } = resolveLocalRerankConfig(config)
  return {
    modelKey: JSON.stringify(['local-rerank', endpoint, model]),
    async rerank(query, documents, topN, signal) {
      signal?.throwIfAborted()
      if (documents.length === 0) return []
      const boundedTopN = Math.min(documents.length, Math.max(1, Math.trunc(topN)))
      const timeout = AbortSignal.timeout(RERANK_TIMEOUT_MS)
      const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          query,
          documents: documents.map(clampRerankDocument),
          top_n: boundedTopN,
        }),
        signal: requestSignal,
      })
      if (!response.ok) {
        cancelKnowledgeStream(response.body, 'local-rerank-body-cancel', requestSignal)
        throw new Error(`knowledge: 本地精排服务返回 HTTP ${response.status}。`)
      }
      const content: unknown = await response.json()
      const rows = content !== null && typeof content === 'object' && 'results' in content
        ? content.results
        : undefined
      return parseRerankResults(rows, documents.length, 'knowledge: 本地精排响应格式错误。')
    },
  }
}

/**
 * Create a DashScope Bailian rerank provider routing `qwen3-rerank` to `compatible-api/v1/reranks`
 * and `gte-rerank-v2` to the native `/api/v1/services/rerank/text-rerank/text-rerank` endpoint.
 * @param config - Authorized Bailian region and rerank model selection.
 * @param readKey - On-demand credential reader verifying live workspace consent.
 * @returns Host rerank provider scoped strictly to `.avenlo/knowledge/` documents.
 */
export function createBailianRerankProvider(
  config: Pick<BailianRerankSettings, 'region' | 'model'>,
  readKey: () => Promise<string | undefined>,
): KnowledgeRerankProvider {
  const { region, model } = config
  if (!BAILIAN_EMBEDDING_REGIONS.includes(region) || !BAILIAN_RERANK_MODELS.includes(model)) {
    throw new Error('knowledge: 百炼精排地域或模型不受支持。')
  }
  return {
    modelKey: JSON.stringify(['bailian-rerank', region, model]),
    documentScope: 'knowledge-directory',
    async rerank(query, documents, topN, signal) {
      signal?.throwIfAborted()
      if (documents.length === 0) return []
      const key = await readKey()
      signal?.throwIfAborted()
      if (key === undefined) {
        throw new Error('knowledge: 请先在模型或语音通话设置中保存百炼 API 密钥。')
      }
      const boundedTopN = Math.min(documents.length, Math.max(1, Math.trunc(topN)))
      const boundedDocs = documents.map(clampRerankDocument)
      const isCompatible = model === 'qwen3-rerank'
      const url = isCompatible ? COMPATIBLE_ENDPOINTS[region] : NATIVE_ENDPOINTS[region]
      const body = isCompatible
        ? { model, query, documents: boundedDocs, top_n: boundedTopN }
        : { model, input: { query, documents: boundedDocs }, parameters: { top_n: boundedTopN, return_documents: false } }
      const timeout = AbortSignal.timeout(RERANK_TIMEOUT_MS)
      const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: requestSignal,
      })
      if (!response.ok) {
        cancelKnowledgeStream(response.body, 'bailian-rerank-body-cancel', requestSignal)
        throw new Error(`knowledge: 百炼精排服务返回 HTTP ${response.status}。`)
      }
      const content: unknown = await response.json()
      const errorMessage = 'knowledge: 百炼精排响应格式与所选模型协议不匹配。'
      const rows = isCompatible
        ? (content !== null && typeof content === 'object' && 'results' in content ? content.results : undefined)
        : (
          content !== null
          && typeof content === 'object'
          && 'output' in content
          && content.output !== null
          && typeof content.output === 'object'
          && 'results' in content.output
            ? content.output.results
            : undefined
        )
      return parseRerankResults(rows, documents.length, errorMessage)
    },
  }
}
