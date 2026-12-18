/** Host-only HTTP client for the RAGFlow v1.0.0 dataset API. */

const PAGE_SIZE = 100 // internal/common/pagination.go
const MAX_LIST_ITEMS = 50_000
const MAX_JSON_BYTES = 16 * 1024 * 1024
const MAX_CHUNK_LIST_BYTES = 32 * 1024 * 1024
const PARENT_CHUNK_ORDER_BASE = 2 ** 30 // internal/common/constants.go

/** Connection and transport for one self-managed RAGFlow server. */
export interface RagflowApiOptions {
  readonly endpoint: string
  readonly apiKey: string
  readonly timeoutMs?: number
  readonly fetch?: typeof fetch
}

/** Identity and counts returned by the selected RAGFlow dataset. */
export interface RagflowDataset {
  readonly id: string
  readonly name: string
  readonly permission?: string
  readonly embeddingModel?: string
  readonly documentCount?: number
  readonly chunkCount?: number
}

/** Normalized state of the current ingestion task. */
export type RagflowDocumentStatus = 'unstarted' | 'queued' | 'running' | 'done' | 'cancelled' | 'failed'

/** Document metadata projected from upload and list responses. */
export interface RagflowDocument {
  readonly id: string
  readonly datasetId: string
  readonly name: string
  readonly status: RagflowDocumentStatus
  readonly chunkCount: number
  readonly size?: number
  readonly progress?: number
  readonly contentHash?: string
}

/** Chunk content and its owning dataset and document. */
export interface RagflowChunk {
  readonly id: string
  readonly datasetId: string
  readonly documentId: string
  readonly content: string
  readonly documentName?: string
  readonly similarity?: number
  readonly positions?: readonly (readonly number[])[]
}

/** Filters applied to document pages. */
export interface RagflowDocumentFilters {
  readonly name?: string
  readonly id?: string
  readonly status?: RagflowDocumentStatus
}

/** A page and the total matching items upstream. */
export interface RagflowPage<T> {
  readonly items: readonly T[]
  readonly total: number
}

/** Machine-readable failures exposed to the knowledge Host. */
type RagflowErrorKind = 'configuration' | 'cancelled' | 'timeout' | 'network' | 'http' | 'api'
  | 'protocol' | 'limit' | 'unavailable'

const ERROR_MESSAGES: Record<RagflowErrorKind, string> = {
  configuration: 'RAGFlow 请求配置无效。',
  cancelled: 'RAGFlow 请求已取消。',
  timeout: 'RAGFlow 请求超时。',
  network: '无法连接 RAGFlow 或读取其响应。',
  http: 'RAGFlow HTTP 请求失败。',
  api: 'RAGFlow 服务拒绝了请求。',
  protocol: 'RAGFlow 响应与 v1.0.0 接口约定不符。',
  limit: 'RAGFlow 返回的数据超出读取上限。',
  unavailable: 'RAGFlow 分块当前不可用。',
}

/** Safe failure without server response text, credentials or request payloads. */
class RagflowError extends Error {
  /** Numeric RAGFlow application error code when `kind === 'api'`. */
  readonly code?: number
  /** HTTP response status code when `kind === 'http'`. */
  readonly status?: number

  /** Failure classification category. */
  readonly kind: RagflowErrorKind

  constructor(kind: RagflowErrorKind, detail?: number) {
    super(`${ERROR_MESSAGES[kind]}${detail === undefined ? '' : ` (${detail})`}`)
    this.kind = kind
    this.name = 'RagflowError'
    if (kind === 'api' && detail !== undefined) this.code = detail
    if (kind === 'http' && detail !== undefined) this.status = detail
  }
}

const RUN_STATES: Record<RagflowDocumentStatus, readonly string[]> = {
  unstarted: ['UNSTART'],
  queued: ['CREATED', 'SCHEDULED'],
  running: ['RUNNING', 'STOPPING'],
  done: ['COMPLETED'],
  cancelled: ['STOPPED'],
  failed: ['FAILED'],
}

function failProtocol(): never {
  throw new RagflowError('protocol')
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return failProtocol()
  return value as Record<string, unknown>
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) return failProtocol()
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') return failProtocol()
  return value
}

function optionalText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : text(value)
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return failProtocol()
  return value
}

function optionalCount(value: unknown): number | undefined {
  return value === undefined || value === null ? undefined : count(value)
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) return failProtocol()
  return value
}

function resourceId(value: unknown, kind: 'configuration' | 'protocol' = 'configuration'): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) throw new RagflowError(kind)
  return value
}

function datasetValue(value: unknown): RagflowDataset {
  const row = record(value)
  const permission = optionalText(row.permission)
  const embeddingModel = optionalText(row.embedding_model)
  const documentCount = optionalCount(row.document_count)
  const chunkCount = optionalCount(row.chunk_count)
  return {
    id: resourceId(row.id, 'protocol'), name: text(row.name),
    ...(permission !== undefined && { permission }),
    ...(embeddingModel !== undefined && { embeddingModel }),
    ...(documentCount !== undefined && { documentCount }),
    ...(chunkCount !== undefined && { chunkCount }),
  }
}

function documentValue(value: unknown, datasetId: string): RagflowDocument {
  const row = record(value)
  if (row.dataset_id !== datasetId) return failProtocol()
  const runState = text(row.ingestion_status)
  const status = (Object.keys(RUN_STATES) as RagflowDocumentStatus[]).find(state => RUN_STATES[state].includes(runState))
  if (status === undefined) return failProtocol()
  const size = optionalCount(row.size)
  const progress = optionalNumber(row.progress)
  const contentHash = optionalText(row.content_hash)
  return {
    id: resourceId(row.id, 'protocol'), datasetId, name: text(row.name), status, chunkCount: count(row.chunk_count),
    ...(size !== undefined && { size }),
    ...(progress !== undefined && { progress }),
    ...(contentHash !== undefined && { contentHash }),
  }
}

function chunkPositions(value: unknown): RagflowChunk['positions'] {
  if (value === undefined || value === null || value === '') return undefined
  let raw: unknown = value
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value)
    } catch (_error) {
      // Some document engines return display-only position strings.
      return undefined
    }
  }
  if (!Array.isArray(raw)) return undefined
  const values: unknown[] = raw
  // Engine responses may flatten the five cells per rectangle. A page cell can itself be a list.
  const flat = values.length % 5 === 0 && values.some(value => typeof value === 'number')
  const rows = flat ? Array.from({ length: values.length / 5 }, (_, i) => values.slice(i * 5, i * 5 + 5)) : values
  const positions: number[][] = []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5) continue
    const rawRow: unknown[] = row
    const [page, ...coordinates] = rawRow
    if (!coordinates.every((coord): coord is number => typeof coord === 'number' && Number.isFinite(coord))) continue
    const pages: readonly unknown[] = Array.isArray(page) ? page : [page]
    for (const pageNumber of pages) {
      if (typeof pageNumber === 'number' && Number.isFinite(pageNumber)) positions.push([pageNumber, ...coordinates])
    }
  }
  return positions.length > 0 ? positions : undefined
}

function chunkValue(value: unknown, datasetId: string): RagflowChunk {
  const row = record(value)
  // The single-chunk endpoint returns an engine row and the list and search endpoints use SDK field names.
  const rawDataset = row.dataset_id ?? row.kb_id
  if (rawDataset !== datasetId && !(Array.isArray(rawDataset) && rawDataset.length === 1 && rawDataset[0] === datasetId)) {
    return failProtocol()
  }
  const documentName = optionalText(row.document_keyword ?? row.document_name ?? row.docnm_kwd)
  const similarity = optionalNumber(row.similarity)
  const positions = chunkPositions(row.positions ?? row.position_int)
  return {
    id: resourceId(row.id ?? row.chunk_id, 'protocol'), datasetId,
    documentId: resourceId(row.document_id ?? row.doc_id, 'protocol'),
    content: text(row.content ?? row.content_with_weight),
    ...(documentName !== undefined && { documentName }),
    ...(similarity !== undefined && { similarity }),
    ...(positions !== undefined && { positions }),
  }
}

/**
 * Normalize the server base used for credential binding and API requests.
 * @param value - HTTPS or loopback HTTP base, optionally with a proxy prefix or /api/v1.
 * @returns Canonical server base without a trailing slash or API suffix.
 */
export function normalizeRagflowEndpoint(value: string): string {
  let endpoint: URL
  try {
    endpoint = new URL(value)
  } catch {
    throw new RagflowError('configuration')
  }
  const loopback = ['localhost', '[::1]'].includes(endpoint.hostname) || endpoint.hostname.startsWith('127.')
    && /^127\.\d+\.\d+\.\d+$/u.test(endpoint.hostname)
  if (endpoint.username || endpoint.password || endpoint.href.includes('?') || endpoint.href.includes('#')
      || !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback))) {
    throw new RagflowError('configuration')
  }
  const prefix = endpoint.pathname.replace(/\/+$/u, '')
  const base = prefix.endsWith('/api/v1') ? prefix.slice(0, -'/api/v1'.length) : prefix
  return `${endpoint.origin}${base}`
}

function pageQuery(page: number, pageSize: number): URLSearchParams {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize)
      || pageSize < 1 || pageSize > PAGE_SIZE || !Number.isSafeInteger(page * pageSize)) {
    throw new RagflowError('configuration')
  }
  return new URLSearchParams({ page: String(page), page_size: String(pageSize) })
}

function jsonBody(value: object): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  void body?.cancel().catch((error: unknown) => {
    console.debug('[avenlo-ragflow] response body cancel ignored:', error instanceof Error ? error.name : error)
  })
}

async function readBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    cancelBody(response.body)
    throw new RagflowError('limit')
  }
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const cancel = () => {
    void reader.cancel().catch((error: unknown) => {
      console.debug('[avenlo-ragflow] stream reader cancel ignored:', error instanceof Error ? error.name : error)
    })
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const result = await reader.read()
      signal.throwIfAborted()
      if (result.done) break
      size += result.value.byteLength
      if (size > maxBytes) {
        cancel()
        throw new RagflowError('limit')
      }
      chunks.push(result.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const part of chunks) {
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return bytes
}

async function readEnvelope(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  const bytes = await readBytes(response, MAX_JSON_BYTES, signal)
  let decoded: unknown
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return failProtocol()
  }
  const envelope = record(decoded)
  if (typeof envelope.code !== 'number' || !Number.isSafeInteger(envelope.code)) return failProtocol()
  if (envelope.code !== 0) throw new RagflowError('api', envelope.code)
  return envelope
}

/** Direct authenticated access to the pinned RAGFlow dataset and retrieval endpoints. */
export class RagflowApi {
  readonly #endpoint: string
  readonly #apiKey: string
  readonly #timeoutMs: number
  readonly #fetch: typeof fetch

  constructor(options: RagflowApiOptions) {
    this.#endpoint = `${normalizeRagflowEndpoint(options.endpoint)}/api/v1`
    if (!/^[\x21-\x7E]+$/u.test(options.apiKey)) throw new RagflowError('configuration')
    this.#apiKey = options.apiKey
    this.#timeoutMs = options.timeoutMs ?? 30_000
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 2_147_483_647) {
      throw new RagflowError('configuration')
    }
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  /**
   * Read the dataset bound to an explicitly configured ID.
   * @param datasetId - RAGFlow dataset ID.
   * @param signal - Optional operation cancellation.
   * @returns Server dataset identity and counts.
   */
  async getDataset(datasetId: string, signal?: AbortSignal): Promise<RagflowDataset> {
    const data = datasetValue((await this.#envelope(`/datasets/${resourceId(datasetId)}`, {}, signal)).data)
    if (data.id !== datasetId) return failProtocol()
    return data
  }

  /**
   * Find datasets whose returned names exactly match.
   * @param name - Requested dataset name.
   * @param signal - Optional operation cancellation.
   * @returns Accessible datasets with that exact name.
   */
  async findDatasets(name: string, signal?: AbortSignal): Promise<readonly RagflowDataset[]> {
    const datasets = await this.#collect(signal, async (page, pageSize, listSignal) => {
      const query = pageQuery(page, pageSize)
      query.set('name', name)
      const envelope = await this.#envelope(`/datasets?${query}`, {}, listSignal)
      return { items: list(envelope.data).map(datasetValue), total: count(envelope.total_datasets) }
    })
    return datasets.filter(dataset => dataset.name === name)
  }

  /**
   * Create a private dataset using an upstream built-in parser. A timed-out create can have committed.
   * @param options - Dataset name and optional server model and parser selections.
   * @param signal - Optional operation cancellation.
   * @returns Created dataset, including its actual server-assigned name and ID.
   */
  async createDataset(
    options: { readonly name: string; readonly embeddingModel?: string; readonly parserId?: string },
    signal?: AbortSignal,
  ): Promise<RagflowDataset> {
    const endpoint = await this.#envelope('/datasets', jsonBody({
      name: options.name, embedding_model: options.embeddingModel,
      permission: 'me', parse_type: 1, parser_id: options.parserId ?? 'naive',
    }), signal)
    return datasetValue(endpoint.data)
  }

  /**
   * Upload the original bytes. A timed-out upload can have committed.
   * @param datasetId - Target dataset ID.
   * @param name - Original file name.
   * @param bytes - Original file bytes.
   * @param signal - Optional operation cancellation.
   * @returns Metadata identifying the uploaded document.
   */
  async uploadDocument(datasetId: string, name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<RagflowDocument> {
    if (!name || /[\\/\u0000\r\n]/u.test(name) || name === '.' || name === '..') throw new RagflowError('configuration')
    const form = new FormData()
    form.append('file', new Blob([Uint8Array.from(bytes)]), name)
    const envelope = await this.#envelope(`/datasets/${resourceId(datasetId)}/documents`, { method: 'POST', body: form }, signal)
    const documents = list(envelope.data)
    if (documents.length !== 1) return failProtocol()
    return documentValue(documents[0], datasetId)
  }

  /**
   * List every document in a dataset, within bounded size and page limits.
   * @param datasetId - Target dataset ID.
   * @param signal - Optional operation cancellation.
   * @returns Dataset documents in server order.
   */
  async listDocuments(datasetId: string, signal?: AbortSignal): Promise<readonly RagflowDocument[]> {
    return this.#collect(signal, (page, size, listSignal) => this.#documentPage(datasetId, page, size, undefined, listSignal))
  }

  /**
   * List one document page. Exact name matching verifies candidates from the server.
   * @param datasetId - Target dataset ID.
   * @param page - One-based page number.
   * @param pageSize - Page size from 1 to 100.
   * @param signal - Optional operation cancellation.
   * @param filters - Optional exact name, ID or ingestion-state filters.
   * @returns The requested page and total matching documents.
   */
  async pageDocuments(
    datasetId: string, page: number, pageSize: number, signal?: AbortSignal, filters?: RagflowDocumentFilters,
  ): Promise<RagflowPage<RagflowDocument>> {
    if (filters?.name === undefined) return this.#documentPage(datasetId, page, pageSize, filters, signal)
    pageQuery(page, pageSize)
    const candidates = await this.#collect(signal,
      (remotePage, size, listSignal) => this.#documentPage(datasetId, remotePage, size, filters, listSignal))
    const matches = candidates.filter(document => document.name === filters.name)
    return { items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length }
  }

  /**
   * Start asynchronous parsing for named documents. RAGFlow can replace prior results when reparsing.
   * @param datasetId - Owning dataset ID.
   * @param documentIds - Nonempty list of unique document IDs.
   * @param signal - Optional request cancellation. This does not stop jobs already accepted upstream.
   */
  async parseDocuments(datasetId: string, documentIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (documentIds.length === 0 || new Set(documentIds).size !== documentIds.length) throw new RagflowError('configuration')
    const ids = documentIds.map(id => resourceId(id))
    await this.#envelope(`/datasets/${resourceId(datasetId)}/chunks`, jsonBody({ document_ids: ids }), signal)
  }

  /**
   * Fetch the original file bytes, including when the uploaded file itself is JSON.
   * @param datasetId - Owning dataset ID.
   * @param documentId - RAGFlow document ID.
   * @param maxBytes - Download size cap.
   * @param signal - Optional operation cancellation.
   * @returns Original file content delivered as an attachment.
   */
  async downloadDocument(datasetId: string, documentId: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RagflowError('configuration')
    return this.#send(this.#documentPath(datasetId, documentId), {}, signal, async (response, requestSignal) => {
      if (/^attachment(?:;|$)/iu.test(response.headers.get('content-disposition') ?? '')) {
        return readBytes(response, maxBytes, requestSignal)
      }
      await readEnvelope(response, requestSignal)
      return failProtocol()
    })
  }

  /**
   * List all available chunks after the caller has confirmed ingestion is complete.
   * @param datasetId - Owning dataset ID.
   * @param documentId - RAGFlow document ID.
   * @param signal - Optional operation cancellation.
   * @returns Available document chunks in server order.
   */
  async listChunks(datasetId: string, documentId: string, signal?: AbortSignal): Promise<readonly RagflowChunk[]> {
    let bytes = 0
    const encoder = new TextEncoder()
    return this.#collect(signal, async (page, pageSize, listSignal) => {
      const query = pageQuery(page, pageSize)
      query.set('available', 'true')
      const path = `${this.#documentPath(datasetId, documentId)}/chunks?${query}`
      const data = record((await this.#envelope(path, {}, listSignal)).data)
      const items = list(data.chunks).map((value) => {
        if (record(value).available === false) return failProtocol()
        const chunk = chunkValue(value, datasetId)
        if (chunk.documentId !== documentId) return failProtocol()
        bytes += encoder.encode(JSON.stringify(chunk)).byteLength
        if (bytes > MAX_CHUNK_LIST_BYTES) throw new RagflowError('limit')
        return chunk
      })
      return { items, total: count(data.total) }
    })
  }

  /**
   * Read an available chunk in its owning document.
   * @param datasetId - Owning dataset ID.
   * @param documentId - Owning document ID.
   * @param chunkId - Requested chunk ID.
   * @param signal - Optional operation cancellation.
   * @returns Chunk content and source identity.
   */
  async getChunk(datasetId: string, documentId: string, chunkId: string, signal?: AbortSignal): Promise<RagflowChunk> {
    const path = `${this.#documentPath(datasetId, documentId)}/chunks/${resourceId(chunkId)}`
    const row = record((await this.#envelope(path, {}, signal)).data)
    const disabled = row.available === false || row.available_int === 0 || row.available_int === '0'
    const parent = typeof row.chunk_order_int === 'number' && row.chunk_order_int >= PARENT_CHUNK_ORDER_BASE
    // RAGFlow retrieves hidden parent rows by promoting their ranked source children.
    if (disabled && !parent) throw new RagflowError('unavailable')
    const chunk = chunkValue(row, datasetId)
    if (chunk.id !== chunkId || chunk.documentId !== documentId) return failProtocol()
    return chunk
  }

  /**
   * Retrieve ranked chunks in the selected dataset, optionally scoped to specific documents.
   * @param datasetId - Target dataset ID.
   * @param question - Original lookup question.
   * @param limit - Maximum results, between 1 and 100.
   * @param documentIds - Optional nonempty allowed document set.
   * @param signal - Optional operation cancellation.
   * @returns Ranked chunks with validated source identities.
   */
  async retrieve(
    datasetId: string, question: string, limit: number, documentIds?: readonly string[], signal?: AbortSignal,
  ): Promise<readonly RagflowChunk[]> {
    resourceId(datasetId)
    pageQuery(1, limit)
    const scope = documentIds === undefined ? undefined : new Set(documentIds.map(id => resourceId(id)))
    if (scope?.size === 0) return []
    const result = await this.#envelope('/retrieval', jsonBody({
      dataset_ids: [datasetId], document_ids: scope === undefined ? undefined : [...scope],
      question, page: 1, page_size: limit, include_knowledge_compilation: false,
    }), signal)
    const data = record(result.data)
    const total = count(data.total)
    const items = data.chunks === null && total === 0 ? [] : list(data.chunks)
    if (items.length > limit) return failProtocol()
    return items.map((value) => {
      const chunk = chunkValue(value, datasetId)
      if (scope && !scope.has(chunk.documentId)) return failProtocol()
      return chunk
    })
  }

  async #documentPage(
    datasetId: string, page: number, pageSize: number, filters: RagflowDocumentFilters | undefined, signal: AbortSignal | undefined,
  ): Promise<RagflowPage<RagflowDocument>> {
    const query = pageQuery(page, pageSize)
    if (filters?.id !== undefined) query.set('ids', resourceId(filters.id))
    // The singular name filter returns a generic data error when no document exists.
    // MySQL LIKE interprets backslashes as escapes, so scan that uncommon name without the candidate filter.
    if (filters?.name && !filters.name.includes('\\')) query.set('keywords', filters.name)
    if (filters?.status !== undefined) {
      for (const run of RUN_STATES[filters.status]) query.append('run', run)
    }
    const path = `/datasets/${resourceId(datasetId)}/documents?${query}`
    const data = record((await this.#envelope(path, {}, signal)).data)
    const total = count(data.total)
    const items = list(data.docs).map(value => documentValue(value, datasetId))
    if (items.length !== Math.max(0, Math.min(pageSize, total - (page - 1) * pageSize))
        || items.some(item => (filters?.id !== undefined && filters.id !== item.id)
          || (filters?.status !== undefined && filters.status !== item.status))) return failProtocol()
    return { items, total }
  }

  #documentPath(datasetId: string, documentId: string): string {
    return `/datasets/${resourceId(datasetId)}/documents/${resourceId(documentId)}`
  }

  async #collect<T extends { readonly id: string }>(
    cancellation: AbortSignal | undefined,
    fetchPage: (page: number, pageSize: number, signal: AbortSignal) => Promise<RagflowPage<T>>,
  ): Promise<readonly T[]> {
    const deadline = AbortSignal.timeout(this.#timeoutMs)
    const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline
    const items = new Map<string, T>()
    let total: number | undefined
    try {
      for (let page = 1; total === undefined || items.size < total; page++) {
        const data = await fetchPage(page, PAGE_SIZE, signal)
        total ??= data.total
        if (total > MAX_LIST_ITEMS) throw new RagflowError('limit')
        if (data.total !== total || data.items.length !== Math.min(PAGE_SIZE, total - items.size)) return failProtocol()
        for (const item of data.items) {
          if (items.has(item.id)) return failProtocol()
          items.set(item.id, item)
        }
      }
    } catch (error) {
      if (deadline.aborted && !cancellation?.aborted) throw new RagflowError('timeout')
      throw error
    }
    return [...items.values()]
  }

  #envelope(path: string, options: RequestInit, cancellation: AbortSignal | undefined): Promise<Record<string, unknown>> {
    return this.#send(path, options, cancellation, readEnvelope)
  }

  async #send<T>(
    path: string, options: RequestInit, cancellation: AbortSignal | undefined,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const endpoint = new URL(`${this.#endpoint}${path}`)
    const headers = new Headers(options.headers)
    headers.set('authorization', `Bearer ${this.#apiKey}`)
    const deadline = AbortSignal.timeout(this.#timeoutMs)
    const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline
    try {
      signal.throwIfAborted()
      const response = await this.#fetch(endpoint, { ...options, headers, redirect: 'error', signal })
      if (!response.ok || response.redirected) {
        cancelBody(response.body)
        throw new RagflowError('http', response.status)
      }
      return await read(response, signal)
    } catch (error) {
      if (cancellation?.aborted) throw new RagflowError('cancelled')
      if (deadline.aborted) throw new RagflowError('timeout')
      if (error instanceof RagflowError) throw error
      throw new RagflowError('network')
    }
  }
}
