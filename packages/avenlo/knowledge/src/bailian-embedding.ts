/** Host adapter for the registered workspace's explicitly enabled Bailian embedding model. */
import { credentialKey, credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { cancelKnowledgeStream, reportKnowledgeUnexpectedFallback } from './events.ts'
import { isKnowledgeVector, type KnowledgeEmbeddingProvider } from './local-embedding.ts'
import { BAILIAN_EMBEDDING_MODELS, BAILIAN_EMBEDDING_REGIONS, type BailianEmbeddingSettings } from './types.ts'

type Connection = Pick<BailianEmbeddingSettings, 'region' | 'model'>
const DIMENSIONS = 1024
const ENDPOINTS: Record<Connection['region'], string> = {
  beijing: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
  singapore: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings',
}
const BATCH_LIMIT: Record<Connection['model'], number> = {
  'text-embedding-v4': 10,
  'qwen3.7-text-embedding': 20,
}
const VOICE_KEY = credentialKey('avenlo-voice', 'aliyun')
const LEGACY_VOICE_KEY = credentialKey('dsh-livevoice', 'aliyun')
const BAILIAN_MODEL_KEY = credentialRef('DASHSCOPE_API_KEY')

/**
 * Resolve the same credentials as voice, without updating or migrating either record.
 * @param credentials - DSH Host credential service, when present.
 * @param env - Host environment, with no endpoint overrides.
 * @returns The first usable API key from the active or legacy voice record, model reference, or environment.
 */
export async function readBailianEmbeddingKey(
  credentials: Pick<CredentialProvider, 'readRecord' | 'resolve'> | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  for (const id of [VOICE_KEY, LEGACY_VOICE_KEY]) {
    try {
      const record = await credentials?.readRecord(id)
      const key = record?.kind === 'api-key' ? record.key?.trim() : undefined
      if (key) return key
    } catch (error: unknown) {
      // The alternate credential source can still supply the key.
      if (error instanceof TypeError || error instanceof ReferenceError) {
        reportKnowledgeUnexpectedFallback('bailian-credential-record', error, undefined, true)
      }
    }
  }
  try {
    const key = (await credentials?.resolve(BAILIAN_MODEL_KEY))?.value.trim()
    if (key) return key
  } catch (error: unknown) {
    // The explicit Host environment remains usable.
    if (error instanceof TypeError || error instanceof ReferenceError) {
      reportKnowledgeUnexpectedFallback('bailian-credential-resolve', error, undefined, true)
    }
  }
  return env.DASHSCOPE_API_KEY?.trim() || undefined
}

function readBatch(content: unknown, model: Connection['model'], size: number): readonly (readonly number[])[] {
  const invalid = () => new Error('knowledge: 百炼词向量响应与所选模型、批次或维度不匹配。')
  if (content === null || typeof content !== 'object' || !('model' in content) || content.model !== model
    || !('data' in content) || !Array.isArray(content.data) || content.data.length !== size) throw invalid()
  const vectors: number[][] = Array.from({ length: size }, () => [])
  const rows: unknown[] = content.data
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || !('index' in row) || !('embedding' in row)
      || typeof row.index !== 'number' || !Number.isInteger(row.index) || row.index < 0 || row.index >= size
      || !isKnowledgeVector(row.embedding) || row.embedding.length !== DIMENSIONS
      || !row.embedding.some(value => Math.fround(value) !== 0) || (vectors[row.index]?.length ?? 0) > 0) throw invalid()
    vectors[row.index] = row.embedding
  }
  return vectors
}

/**
 * Bind the explicitly selected model to a fixed official regional endpoint.
 * @param config - Allowed Bailian region and text model.
 * @param readKey - Read the Host credential on request.
 * @returns A provider whose batches are returned only after every row validates.
 */
export function createBailianEmbeddingProvider(
  config: Connection,
  readKey: () => Promise<string | undefined>,
): KnowledgeEmbeddingProvider {
  const { region, model } = config
  if (!BAILIAN_EMBEDDING_REGIONS.includes(region) || !BAILIAN_EMBEDDING_MODELS.includes(model)) {
    throw new Error('knowledge: 百炼词向量地域或模型不受支持。')
  }
  return {
    modelKey: JSON.stringify(['bailian', region, model, DIMENSIONS]),
    documentScope: 'knowledge-directory',
    async embed(texts, signal) {
      signal?.throwIfAborted()
      if (texts.length === 0) return []
      const vectors: (readonly number[])[] = []
      const limit = BATCH_LIMIT[model]
      for (let offset = 0; offset < texts.length; offset += limit) {
        signal?.throwIfAborted()
        const key = await readKey()
        signal?.throwIfAborted()
        if (key === undefined) throw new Error('knowledge: 请先在模型或语音通话设置中保存百炼 API 密钥。')
        const input = texts.slice(offset, offset + limit)
        const timeout = AbortSignal.timeout(10_000)
        const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
        const response = await fetch(ENDPOINTS[region], {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, input, dimensions: DIMENSIONS, encoding_format: 'float' }),
          signal: requestSignal,
        })
        if (!response.ok) {
          cancelKnowledgeStream(response.body, 'bailian-embedding-body-cancel', requestSignal)
          throw new Error(`knowledge: 百炼词向量服务返回 HTTP ${response.status}。`)
        }
        vectors.push(...readBatch(await response.json(), model, input.length))
      }
      signal?.throwIfAborted()
      return vectors
    },
  }
}
