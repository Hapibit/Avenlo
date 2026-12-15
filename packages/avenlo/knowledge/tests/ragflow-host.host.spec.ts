import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as knowledgePlugin from '../src/ragflow.ts'

const endpoint = 'https://ragflow.test'
const uploadUrl = 'http://host/api/avenlo/knowledge/upload'
const datasetId = 'dataset-a'
const documentId = 'original-a'
const fixtureName = 'manual.txt'
const fixtureText = 'Published by the owner. Case ID is A772.'
const success = (data: unknown) => Response.json({ code: 0, data })
const document = (ingestion_status = 'UNSTART') => ({
  id: documentId, dataset_id: datasetId, name: fixtureName, size: fixtureText.length,
  ingestion_status, chunk_count: ingestion_status === 'COMPLETED' ? 1 : 0,
})

async function harness(config: Schemastery.TypeS<typeof knowledgePlugin.Config> = {}, trustedEndpoint = endpoint) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-ragflow-host-')))
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', join(root, 'dsh-home'))
  vi.stubEnv('RAGFLOW_API_KEY', 'synthetic-ragflow')
  vi.stubEnv('RAGFLOW_BASE_URL', trustedEndpoint)
  await Promise.all([mkdir(workspace), mkdir(other)])
  const workspaces = new Map([['a', workspace], ['b', other]])
  const memberships = new Map<string, SessionId[]>()
  const list = (): Workspace[] => [...workspaces].map(([id, path]) => ({
    id: WorkspaceId(id), path, title: id, createdAt: '2026-01-01', updatedAt: '2026-01-01',
    sessionIds: memberships.get(id) ?? [],
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }))
  ctx.provide('workspaceRegistry', {
    list,
    get: (id: WorkspaceId) => list().find(workspace => workspace.id === id),
  } as Context['workspaceRegistry'])
  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  const plugin = await ctx.plugin(knowledgePlugin, config)
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const upload = async (name: string, body: string, workspaceId = 'a') => {
    const query = new URLSearchParams({ workspaceId, name })
    const response = await shared.fetch(new Request(`${uploadUrl}?${query.toString()}`, {
      method: 'POST', body, headers: { 'content-type': 'application/octet-stream' },
    }), owner)
    expect(response.status).toBe(200)
    const result: unknown = await response.json()
    return result
  }
  const ownerContext = ctx.extend({
    invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'],
  })
  return {
    workspace, other, plugin, upload,
    get ownerRemote() { return ownerContext.avenloKnowledgeUi },
    async createRootAgent(id: string, workspaceId: string) {
      const sessionId = SessionId(id)
      const entries = memberships.get(workspaceId) ?? []
      memberships.set(workspaceId, [...entries, sessionId])
      return loop.create(sessionId, { provider: 'mock', model: 'mock' }, { cwd: workspaces.get(workspaceId)! })
    },
    executeTool(agent: Agent, name: string, args: Record<string, unknown>) {
      return ctx.tools.execute({
        name, callId: ToolCallId(`ragflow-${name}`), arguments: args, agent, signal: new AbortController().signal,
      })
    },
  }
}

it('requires a self-managed RAGFlow endpoint and binding before persisting an upload', async () => {
  const { workspace, upload, ownerRemote } = await harness()
  const signal = new AbortController().signal
  const expectedRuntime = {
    state: 'unavailable',
    message: '内置 6 容器 Docker 编排已移除，请直接连接外部 RAGFlow 服务。',
  }
  await expect(ownerRemote.ragflowRuntimeStatus(signal)).resolves.toEqual(expectedRuntime)
  await expect(ownerRemote.ragflowRuntimeStart(signal)).resolves.toEqual(expectedRuntime)
  await expect(ownerRemote.ragflowRuntimeStop(signal)).resolves.toEqual(expectedRuntime)
  await expect(ownerRemote.listLibraries(signal))
    .rejects.toMatchObject({ isDSHRemoteError: true, code: 'knowledge/libraries-unsupported' })
  await expect(upload(fixtureName, fixtureText)).resolves.toMatchObject({
    ok: false, error: { code: 'knowledge/ragflow-unavailable' },
  })
  expect(await readdir(workspace)).toEqual([])
})

it('submits an authorized original once across concurrent retries and reports pending parsing', async () => {
  const calls: string[] = []
  let uploaded = false
  let parseState = 'UNSTART'
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url.pathname}`)
    expect(url.origin).toBe(endpoint)
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-ragflow')
    if (url.pathname === `/api/v1/datasets/${datasetId}`) return success({
      id: datasetId, name: 'Dedicated workspace', permission: 'me', chunk_count: 0, document_count: Number(uploaded),
    })
    if (url.pathname === `/api/v1/datasets/${datasetId}/documents` && method === 'GET') {
      return success({ total: Number(uploaded), docs: uploaded ? [document(parseState)] : [] })
    }
    if (url.pathname === `/api/v1/datasets/${datasetId}/documents` && method === 'POST') {
      const item = (init?.body as FormData).get('file')
      expect(item).toBeInstanceOf(File)
      expect(await (item as File).text()).toBe(fixtureText)
      uploaded = true
      return success([document()])
    }
    if (url.pathname === `/api/v1/datasets/${datasetId}/documents/${documentId}`) {
      return new Response(fixtureText, { headers: { 'content-disposition': 'attachment; filename=manual.txt' } })
    }
    if (url.pathname === `/api/v1/datasets/${datasetId}/chunks` && method === 'POST') {
      parseState = 'RUNNING'
      return success(true)
    }
    throw new Error(`Unexpected fixture route ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetch)
  const { workspace, other, upload, ownerRemote } = await harness({ ragflow: { endpoint, workspaceDatasets: { a: datasetId } } })
  await writeFile(join(workspace, 'private-old.txt'), 'Private pre-existing document')
  const results = await Promise.all([upload(fixtureName, fixtureText), upload(fixtureName, fixtureText)])
  for (const receipt of results) {
    expect(receipt).toMatchObject({
      ok: true, value: {
        path: '.avenlo/knowledge/manual.txt',
        file: { status: 'processing' },
        ragflow: { state: 'submitted', documentId },
      },
    })
  }
  expect(await readFile(join(workspace, '.avenlo/knowledge/manual.txt'), 'utf8')).toBe(fixtureText)
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([
    `POST /api/v1/datasets/${datasetId}/documents`, `POST /api/v1/datasets/${datasetId}/chunks`,
  ])
  const callCount = calls.length
  await expect(upload('private.txt', 'Never sent', 'b')).resolves.toMatchObject({
    ok: false, error: { code: 'knowledge/ragflow-unavailable' },
  })
  expect(calls).toHaveLength(callCount)
  expect(await readdir(other)).toEqual([])
  await expect(ownerRemote.workspaceFiles('a', 0, 20, new AbortController().signal)).resolves.toMatchObject({
    total: 1, items: [{ path: fixtureName, status: 'processing' }],
  })
  for (const outcome of ['FAILED', 'STOPPED']) {
    parseState = outcome
    await expect(upload(fixtureName, fixtureText)).resolves.toMatchObject({
      ok: true, value: { file: { status: 'processing' }, ragflow: { state: 'submitted', documentId } },
    })
  }
  parseState = 'COMPLETED'
  await expect(upload(fixtureName, fixtureText)).resolves.toMatchObject({
    ok: true, value: { file: { status: 'indexed' }, ragflow: { state: 'submitted', documentId } },
  })
  expect(calls.filter(call => call === `POST /api/v1/datasets/${datasetId}/documents`)).toHaveLength(1)
  expect(calls.filter(call => call === `POST /api/v1/datasets/${datasetId}/chunks`)).toHaveLength(3)
})

it('queries only the root Session workspace dataset and reads cited content from that document', async () => {
  const chunkId = 'chunk-a'
  const sourceName = 'approval.pdf'
  const source = { provider: 'ragflow', documentId, chunkId }
  const chunk = {
    id: chunkId, dataset_id: datasetId, document_id: documentId, document_name: sourceName,
    content: fixtureText, similarity: 0.9, positions: [[2, 1.5, 20, 8, 10], [3, 1.5, 20, 8, 10]],
  }
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    requests.push(url.pathname)
    if (url.pathname === `/api/v1/datasets/${datasetId}`) return success({
      id: datasetId, name: 'Dedicated workspace', permission: 'me', chunk_count: 1,
      embedding_model: 'text-embedding-v4@Tongyi-Qianwen',
    })
    if (url.pathname === '/api/v1/retrieval') {
      if (typeof init?.body !== 'string') throw new Error('RAGFlow retrieval requires a JSON request body')
      expect(JSON.parse(init.body)).toMatchObject({ dataset_ids: [datasetId], question: 'A772' })
      return success({ total: 1, chunks: [chunk] })
    }
    if (url.pathname === `/api/v1/datasets/${datasetId}/documents`) {
      const id = url.searchParams.get('ids')
      expect(id).not.toBeNull()
      const docs = id === documentId ? [{ ...document('COMPLETED'), name: sourceName, chunk_count: 1 }] : []
      return success({ total: docs.length, docs })
    }
    if (url.pathname === `/api/v1/datasets/${datasetId}/documents/${documentId}/chunks/${chunkId}`) {
      return success({ id: chunkId, kb_id: datasetId, doc_id: documentId, content_with_weight: fixtureText,
        position_int: '[[[2,3],1.5,20,8,10]]' })
    }
    throw new Error(`Unexpected fixture route ${url}`)
  }))
  const host = await harness({ ragflow: { endpoint, workspaceDatasets: { a: datasetId } } })
  const first = await host.createRootAgent('first', 'a')
  const second = await host.createRootAgent('second', 'a')
  const isolated = await host.createRootAgent('isolated', 'b')
  const search = await host.executeTool(first, 'avenlo_kb_search', { query: 'A772' })
  expect(search.isError, JSON.stringify(search)).toBe(false)
  const payload = JSON.parse((search.value as { result: string }).result) as { hits: readonly unknown[] }
  const { hits } = payload
  expect(hits).toMatchObject([{
    path: sourceName, page: 2, endPage: 3, source,
    verifiedSource: { source, page: 2, endPage: 3, content: fixtureText },
  }])
  expect(hits[0]).not.toHaveProperty('sha256')
  expect(hits[0]).not.toHaveProperty('verifiedSource.currentSha256')
  const continued = await host.executeTool(second, 'avenlo_kb_read', {
    path: sourceName, document_id: documentId, chunk_id: chunkId,
  })
  expect(continued.isError, JSON.stringify(continued)).toBe(false)
  expect(JSON.parse((continued.value as { result: string }).result)).toMatchObject({ source, page: 2, endPage: 3, content: fixtureText })
  expect((await host.executeTool(second, 'avenlo_kb_read', {
    path: sourceName, document_id: 'foreign-document', chunk_id: chunkId,
  })).isError).toBe(true)
  const before = requests.length
  expect((await host.executeTool(isolated, 'avenlo_kb_search', { query: 'A772' })).isError).toBe(true)
  expect(requests).toHaveLength(before)
})

it('reports 10,000 remote documents, pages to the last, and reads its citation without scanning the dataset', async () => {
  const corpus = Array.from({ length: 10_000 }, (_, index) => {
    const sequence = String(index + 1).padStart(5, '0')
    const ingestion_status = index === 2 ? 'UNSTART' : index === 4 ? 'STOPPED' : index === 6 ? 'FAILED' : 'COMPLETED'
    return {
      id: `document-${sequence}`, dataset_id: datasetId, name: `volume-${sequence}.txt`,
      ingestion_status, size: 64, chunk_count: Number(ingestion_status === 'COMPLETED'),
    }
  })
  const datasetPath = `/api/v1/datasets/${datasetId}`
  const documentsPath = `${datasetPath}/documents`
  const source = { provider: 'ragflow', documentId: 'document-10000', chunkId: 'chunk-10000' }
  const lastName = 'volume-10000.txt'
  const content = 'CAPACITY-10000 belongs to the final document.'
  const chunk = {
    id: source.chunkId, dataset_id: datasetId, document_id: source.documentId,
    document_name: lastName, content, similarity: 0.95,
  }
  const requests: string[] = []
  const errors: unknown[] = []
  const pages: Array<{ page: number; size: number; run: string | null; id: string | null; returned: number }> = []
  const server = createServer((request, reply) => {
    const ok = (data: unknown) => reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data }))
    void (async () => {
      const url = new URL(request.url ?? '', 'http://127.0.0.1')
      requests.push(`${request.method ?? ''} ${url.pathname}`)
      expect(request.headers.authorization).toBe('Bearer synthetic-ragflow')
      if (url.pathname === datasetPath && request.method === 'GET') return ok({
        id: datasetId, name: 'Capacity fixture', permission: 'me',
        document_count: corpus.length, chunk_count: 9_997,
      })
      if (url.pathname === documentsPath && request.method === 'GET') {
        const page = Number(url.searchParams.get('page'))
        const size = Number(url.searchParams.get('page_size'))
        const run = url.searchParams.get('run')
        const id = url.searchParams.get('ids')
        const matching = corpus.filter(item => (run === null || run === item.ingestion_status) && (id === null || id === item.id))
        const docs = matching.slice((page - 1) * size, page * size)
        pages.push({ page, size, run, id, returned: docs.length })
        return ok({ total: matching.length, docs })
      }
      if (url.pathname === '/api/v1/retrieval' && request.method === 'POST') {
        const parts: Buffer[] = []
        for await (const part of request as AsyncIterable<Buffer>) parts.push(part)
        const body: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
        expect(body).toEqual({
          question: 'CAPACITY-10000', dataset_ids: [datasetId], page: 1, page_size: 1, include_knowledge_compilation: false,
        })
        return ok({ total: 1, chunks: [chunk] })
      }
      if (url.pathname === `${documentsPath}/${source.documentId}/chunks/${source.chunkId}` && request.method === 'GET') {
        return ok(chunk)
      }
      throw new Error(`Unexpected capacity fixture request ${request.method ?? ''} ${url}`)
    })().catch((error: unknown) => {
      errors.push(error)
      reply.writeHead(500).end()
    })
  })
  server.listen(0, '127.0.0.1')
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  }))
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The capacity fixture did not bind TCP')
  const localEndpoint = `http://127.0.0.1:${address.port}`
  const host = await harness({ ragflow: { endpoint: localEndpoint, workspaceDatasets: { a: datasetId } } }, localEndpoint)
  const signal = new AbortController().signal

  const status = await host.ownerRemote.workspaceStatus('a', signal)
  expect(status).toMatchObject({
    ragflow: { state: 'ready', documentCount: 10_000, parsedDocumentCount: 9_997, inspectedFileCount: 100 },
    indexedFileCount: 97, totalChunks: 9_997,
  })
  expect(requests).toHaveLength(3)
  const page = await host.ownerRemote.workspaceFiles('a', 9_900, 100, signal)
  expect(page).toMatchObject({ total: 10_000, offset: 9_900 })
  expect(page.items).toHaveLength(100)
  expect(page.items[0]).toMatchObject({ path: 'volume-09901.txt', ragflowDocumentId: 'document-09901' })
  expect(page.items.at(-1)).toMatchObject({ path: lastName, ragflowDocumentId: source.documentId, status: 'indexed' })
  expect(requests).toHaveLength(5)

  const agent = await host.createRootAgent('kg-capacity-10000', 'a')
  const search = await host.executeTool(agent, 'avenlo_kb_search', { query: 'CAPACITY-10000', top_k: 1 })
  expect(search.isError, JSON.stringify(search)).toBe(false)
  expect(JSON.parse((search.value as { result: string }).result)).toMatchObject({
    hits: [{ path: lastName, source, verifiedSource: { content, source } }],
  })
  expect(requests).toHaveLength(10)
  const read = await host.executeTool(agent, 'avenlo_kb_read', {
    path: lastName, document_id: source.documentId, chunk_id: source.chunkId,
  })
  expect(read.isError, JSON.stringify(read)).toBe(false)
  expect(JSON.parse((read.value as { result: string }).result)).toMatchObject({ path: lastName, source, content })
  expect(requests).toHaveLength(13)
  expect(pages).toEqual([
    { page: 1, size: 100, run: null, id: null, returned: 100 },
    { page: 1, size: 1, run: 'COMPLETED', id: null, returned: 1 },
    { page: 100, size: 100, run: null, id: null, returned: 100 },
    { page: 1, size: 1, run: null, id: source.documentId, returned: 1 },
    { page: 1, size: 1, run: null, id: source.documentId, returned: 1 },
  ])
  expect(errors).toEqual([])
})

it('keeps an environment API key confined to its matching server address', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetch)
  const host = await harness({ ragflow: { endpoint: 'https://other.test', workspaceDatasets: { a: datasetId } } })
  const signal = new AbortController().signal
  await expect(host.ownerRemote.ragflowConnection(signal)).resolves.toEqual({
    active: true, endpoint: 'https://other.test', keyConfigured: false,
  })
  await expect(host.ownerRemote.workspaceStatus('a', signal)).resolves.toMatchObject({
    ragflow: { state: 'unconfigured' },
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('restarts the backend on config updates and prevents a captured old Remote from using its former binding', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetch)
  const host = await harness({ ragflow: { endpoint, workspaceDatasets: { a: datasetId } } })
  const signal = new AbortController().signal
  const oldRemote = host.ownerRemote
  host.plugin.update({ ragflow: { endpoint: 'https://other.test' } })
  await host.plugin.await()
  await expect(oldRemote.workspaceStatus('a', signal)).rejects.toThrow(/disposed/u)
  await expect(host.ownerRemote.ragflowConnection(signal)).resolves.toEqual({
    active: true, endpoint: 'https://other.test', keyConfigured: false,
  })
  await expect(host.ownerRemote.workspaceStatus('a', signal)).resolves.toMatchObject({ ragflow: { state: 'unbound' } })
  expect(fetch).not.toHaveBeenCalled()
})
