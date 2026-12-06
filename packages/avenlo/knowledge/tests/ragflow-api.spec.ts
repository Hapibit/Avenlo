import { describe, expect, it, vi } from 'vitest'
import { normalizeRagflowEndpoint, RagflowApi } from '../src/ragflow/api.ts'

const endpoint = 'http://127.0.0.1:9380'
const apiKey = 'test-ragflow-key'
const dataset = { id: 'ds1', name: 'Avenlo', permission: 'me', chunk_count: 2, document_count: 1 }
const doc = { id: 'doc1', dataset_id: 'ds1', name: '资料.pdf', size: 3, chunk_count: 2 }
const chunk = { id: 'c1', dataset_id: 'ds1', document_id: 'doc1', content: '证据' }

function ok(data?: unknown): Response {
  return Response.json({ code: 0, message: 'success', data })
}

function setup(respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    return respond(new URL(input instanceof Request ? input.url : input), init ?? {})
  })
  const api = new RagflowApi({ endpoint, apiKey, fetch })
  return { api, fetch }
}

function jsonBody(request: RequestInit): unknown {
  if (typeof request.body !== 'string') throw new Error('Expected a JSON request body')
  return JSON.parse(request.body)
}

describe('RAGFlow v1.0.0 HTTP API', () => {
  it('reads dataset identity, queries exact names and creates a private built-in-parser dataset', async () => {
    const { api } = setup((url, request) => {
      expect(new Headers(request.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
      expect(request.redirect).toBe('error')
      expect(url.origin).toBe(endpoint)
      if (url.pathname.endsWith('/ds1')) return ok(dataset)
      expect(url.pathname).toBe('/api/v1/datasets')
      if (request.method === 'POST') {
        expect(jsonBody(request)).toEqual({
          name: 'Avenlo', permission: 'me', embedding_model: 'text-embedding-v4@Tongyi-Qianwen',
          parse_type: 1, parser_id: 'naive',
        })
        return ok({ ...dataset, embedding_model: 'text-embedding-v4@Tongyi-Qianwen' })
      }
      expect(url.searchParams.get('name')).toBe('Avenlo')
      return Response.json({ code: 0, data: [dataset, { id: 'other', name: 'avenlo' }], total_datasets: 2 })
    })
    expect(await api.getDataset('ds1')).toEqual({
      id: 'ds1', name: 'Avenlo', permission: 'me', chunkCount: 2, documentCount: 1,
    })
    expect(await api.findDatasets('Avenlo')).toHaveLength(1)
    expect(await api.createDataset({ name: 'Avenlo', embeddingModel: 'text-embedding-v4@Tongyi-Qianwen' }))
      .toMatchObject({ id: 'ds1', embeddingModel: 'text-embedding-v4@Tongyi-Qianwen' })
  })

  it('uploads original bytes as multipart and accepts asynchronous parsing without data', async () => {
    const input = Uint8Array.of(0, 0xff, 0x70)
    const { api } = setup(async (url, request) => {
      expect(request.method).toBe('POST')
      if (url.pathname.endsWith('/documents')) {
        expect(url.pathname).toBe('/api/v1/datasets/ds1/documents')
        expect(new Headers(request.headers).has('content-type')).toBe(false)
        expect(request.body).toBeInstanceOf(FormData)
        const file = request.body instanceof FormData && request.body.get('file')
        expect(file).toBeInstanceOf(File)
        if (!(file instanceof File)) throw new Error('Expected a multipart file')
        expect(file.name).toBe(doc.name)
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(input)
        return ok([{ ...doc, chunk_count: 0, ingestion_status: 'UNSTART', content_hash: 'server-hash' }])
      }
      expect(url.pathname).toBe('/api/v1/datasets/ds1/chunks')
      expect(jsonBody(request)).toEqual({ document_ids: ['doc1'] })
      return ok()
    })
    expect(await api.uploadDocument('ds1', doc.name, input)).toMatchObject({
      id: 'doc1', datasetId: 'ds1', name: doc.name, size: 3, status: 'unstarted', chunkCount: 0,
      contentHash: 'server-hash',
    })
    await expect(api.parseDocuments('ds1', ['doc1'])).resolves.toBeUndefined()
  })

  it('paginates documents by total and normalizes current Go task states', async () => {
    const states = ['UNSTART', 'CREATED', 'SCHEDULED', 'RUNNING', 'STOPPING', 'COMPLETED', 'STOPPED', 'FAILED']
    const docs = Array.from({ length: 101 }, (_, index) => ({
      ...doc, id: `doc-${index}`, ingestion_status: states[index % states.length], progress: -1,
    }))
    const { api, fetch } = setup((url) => {
      expect(url.pathname).toBe('/api/v1/datasets/ds1/documents')
      const page = Number(url.searchParams.get('page'))
      const size = Number(url.searchParams.get('page_size'))
      return ok({ docs: docs.slice((page - 1) * size, page * size), total: docs.length })
    })
    const result = await api.listDocuments('ds1')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(result).toHaveLength(101)
    expect(result.slice(0, 8).map(({ status }) => status)).toEqual([
      'unstarted', 'queued', 'queued', 'running', 'running', 'done', 'cancelled', 'failed',
    ])
    expect(result[0]?.progress).toBe(-1)
  })

  it('counts exact-name matches and handles absent document IDs with plural filtering', async () => {
    const { api } = setup((url) => {
      if (url.searchParams.get('ids') === 'missing') return ok({ docs: [], total: 0 })
      expect(url.searchParams.get('keywords')).toBe(doc.name)
      return ok({
        docs: [doc, { ...doc, id: 'other', name: `旧${doc.name}` }]
          .map(item => ({ ...item, ingestion_status: 'COMPLETED' })),
        total: 2,
      })
    })
    const result = await api.pageDocuments('ds1', 1, 1, undefined, { name: doc.name })
    expect(result.total).toBe(1)
    expect(result.items[0]?.id).toBe('doc1')
    await expect(api.pageDocuments('ds1', 1, 1, undefined, { id: 'missing' }))
      .resolves.toEqual({ items: [], total: 0 })
  })

  it('uses authoritative state counts and scopes multi-valued running states', async () => {
    const { api } = setup((url) => {
      const run = url.searchParams.getAll('run')
      if (run[0] === 'COMPLETED') return ok({ docs: [{ ...doc, ingestion_status: 'COMPLETED' }], total: 7 })
      expect(run).toEqual(['RUNNING', 'STOPPING'])
      return ok({ docs: [{ ...doc, ingestion_status: 'STOPPING' }], total: 3 })
    })
    await expect(api.pageDocuments('ds1', 1, 1, undefined, { status: 'done' })).resolves.toMatchObject({ total: 7 })
    await expect(api.pageDocuments('ds1', 1, 1, undefined, { status: 'running' })).resolves.toMatchObject({ total: 3 })
  })

  it('fails a changing or repeated multi-page result instead of silently dropping records', async () => {
    const docs = Array.from({ length: 100 }, (_, index) => ({ ...doc, id: `doc-${index}`, ingestion_status: 'COMPLETED' }))
    const { api } = setup((url) => {
      const page = url.searchParams.get('page')
      return ok({ docs: page === '1' ? docs : docs.slice(0, 1), total: 101 })
    })
    await expect(api.listDocuments('ds1')).rejects.toMatchObject({ kind: 'protocol' })
  })

  it('lists available chunks, reads a raw single chunk and filters retrieval by source', async () => {
    const { api } = setup((url, request) => {
      if (url.pathname === '/api/v1/retrieval') {
        expect(jsonBody(request)).toEqual({
          dataset_ids: ['ds1'], document_ids: ['doc1'], question: '问题', page: 1, page_size: 2,
          include_knowledge_compilation: false,
        })
        return ok({ chunks: [{ ...chunk, document_keyword: doc.name, similarity: 0.7, positions: [[0, 1, 2, 3, 4]] }], total: 1 })
      }
      if (url.pathname.endsWith('/c1')) {
        return ok({ id: 'c1', kb_id: 'ds1', doc_id: 'doc1', content_with_weight: '证据', available_int: 1 })
      }
      expect(url.pathname).toBe('/api/v1/datasets/ds1/documents/doc1/chunks')
      expect(url.searchParams.get('available')).toBe('true')
      const page = Number(url.searchParams.get('page'))
      const size = Number(url.searchParams.get('page_size'))
      const chunks = Array.from({ length: 101 }, (_, index) => ({ ...chunk, id: `c${index}` }))
      return ok({ total: chunks.length, chunks: chunks.slice((page - 1) * size, page * size) })
    })
    expect(await api.listChunks('ds1', 'doc1')).toHaveLength(101)
    await expect(api.getChunk('ds1', 'doc1', 'c1')).resolves.toMatchObject({
      id: 'c1', documentId: 'doc1', datasetId: 'ds1', content: '证据',
    })
    expect(await api.retrieve('ds1', '问题', 2, ['doc1'])).toEqual([{
      id: 'c1', documentId: 'doc1', datasetId: 'ds1', content: '证据',
      documentName: doc.name, similarity: 0.7, positions: [[0, 1, 2, 3, 4]],
    }])
  })

  it('rejects wrong-source results, invalid statuses and missing success envelopes', async () => {
    const { api } = setup((url) => {
      if (url.pathname.endsWith('/retrieval')) return ok({ chunks: [{ ...chunk, dataset_id: 'elsewhere' }], total: 1 })
      if (url.pathname.endsWith('/documents')) return ok({ docs: [{ ...doc, ingestion_status: 'UNKNOWN' }], total: 1 })
      return Response.json({ data: dataset })
    })
    await expect(api.retrieve('ds1', 'Q', 2)).rejects.toMatchObject({ kind: 'protocol' })
    await expect(api.pageDocuments('ds1', 1, 1)).rejects.toMatchObject({ kind: 'protocol' })
    await expect(api.getDataset('ds1')).rejects.toMatchObject({ kind: 'protocol' })
  })

  it('reads RAGFlow parent citations and rejects disabled source chunks', async () => {
    const { api } = setup((url) => {
      const id = url.pathname.endsWith('/parent') ? 'parent' : 'disabled'
      return ok({
        id, kb_id: 'ds1', doc_id: 'doc1', content_with_weight: '证据', available_int: 0,
        chunk_order_int: id === 'parent' ? 2 ** 30 : 2,
        position_int: '[[[2,3],1,2,3,4]]',
      })
    })
    await expect(api.getChunk('ds1', 'doc1', 'disabled')).rejects.toMatchObject({ kind: 'unavailable' })
    await expect(api.getChunk('ds1', 'doc1', 'parent')).resolves.toMatchObject({
      positions: [[2, 1, 2, 3, 4], [3, 1, 2, 3, 4]],
    })
  })

  it('preserves each reported page in flat PDF positions returned by retrieval', async () => {
    const { api } = setup(() => ok({
      total: 1,
      chunks: [{ ...chunk, positions: [[4, 5], 10, 20, 30, 40, 8, 11, 21, 31, 41] }],
    }))
    await expect(api.retrieve('ds1', '跨页说明', 1)).resolves.toMatchObject([{
      positions: [[4, 10, 20, 30, 40], [5, 10, 20, 30, 40], [8, 11, 21, 31, 41]],
    }])
  })

  it('rejects app errors without leaking response messages or following a redirect', async () => {
    const { api } = setup((url) => {
      if (url.pathname.endsWith('/one')) return Response.json({ code: 401, message: apiKey })
      return new Response(null, { status: 307, headers: { location: 'https://elsewhere.invalid' } })
    })
    await expect(api.getDataset('one')).rejects.toMatchObject({ kind: 'api', code: 401 })
    await expect(api.getDataset('one')).rejects.not.toThrow(apiKey)
    await expect(api.getDataset('two')).rejects.toMatchObject({ kind: 'http', status: 307 })
  })

  it('validates origin and path tokens before adding authentication', async () => {
    expect(() => new RagflowApi({ endpoint: 'http://remote.example', apiKey })).toThrow()
    expect(() => new RagflowApi({ endpoint: 'https://secret@remote.example', apiKey })).toThrow()
    expect(() => new RagflowApi({ endpoint: 'https://remote.example?token=secret', apiKey })).toThrow()
    expect(() => new RagflowApi({ endpoint: 'https://remote.example/ragflow/', apiKey })).not.toThrow()
    expect(() => new RagflowApi({ endpoint: 'http://[::1]:9380', apiKey })).not.toThrow()
    expect(normalizeRagflowEndpoint('https://EXAMPLE.com:443/ragflow/api/v1/')).toBe('https://example.com/ragflow')
    const { api, fetch } = setup(() => ok(dataset))
    await expect(api.getDataset('..')).rejects.toMatchObject({ kind: 'configuration' })
    await expect(api.getDataset('x/elsewhere')).rejects.toMatchObject({ kind: 'configuration' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('translates caller cancellation and timeouts without disclosing the original exception', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new Error(apiKey))
      }, { once: true })
    }))
    const api = new RagflowApi({ endpoint, apiKey, fetch, timeoutMs: 20 })
    const abort = new AbortController()
    const active = api.getDataset('ds1', abort.signal)
    abort.abort(new Error(apiKey))
    await expect(active).rejects.toMatchObject({ kind: 'cancelled' })
    await expect(api.getDataset('ds1')).rejects.toMatchObject({ kind: 'timeout' })
  })

  it('reads bounded original attachments and recognizes a JSON error on the download route', async () => {
    const input = Uint8Array.of(0, 0xff, 0x70)
    const { api } = setup((url) => {
      if (url.pathname.endsWith('/error')) return Response.json({ code: 102, message: apiKey })
      expect(url.pathname).toBe('/api/v1/datasets/ds1/documents/doc1')
      return new Response(input, { headers: { 'content-disposition': 'attachment; filename="test.pdf"' } })
    })
    await expect(api.downloadDocument('ds1', 'doc1', 3)).resolves.toEqual(input)
    await expect(api.downloadDocument('ds1', 'doc1', 2)).rejects.toMatchObject({ kind: 'limit' })
    await expect(api.downloadDocument('ds1', 'error', 3)).rejects.toMatchObject({ kind: 'api', code: 102 })
  })

  it('cancels the stream when the deadline expires while reading a response body', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body))
    const api = new RagflowApi({ endpoint, apiKey, fetch, timeoutMs: 20 })
    await expect(api.getDataset('ds1')).rejects.toMatchObject({ kind: 'timeout' })
    expect(cancel).toHaveBeenCalledOnce()
  })
})
