import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as raglitePlugin from '../src/raglite.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { verifyRagliteSearch } from '../src/raglite/citations.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { RagflowWorkspaceStore } from '../src/ragflow/store.ts'
import {
  createBailianRerankProvider,
  createLocalRerankProvider,
  resolveLocalRerankConfig,
} from '../src/rerank.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf, buildTestXlsx } from './fixtures.ts'

function uploadBytes(bytes: Uint8Array, name: string): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: new AbortController().signal,
    validateWorkspace: async () => {},
    reportIncomplete: (error) => { throw error },
  }
}

describe('optional cross-encoder rerank, neighbor re-assembly, authorization isolation, and 3-backend format filters', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-rerank-'))
  })

  afterEach(async () => {
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.restoreAllMocks()
    vi.useRealTimers()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('routes qwen3-rerank to /compatible-api/v1/reranks flat JSON and gte-rerank-v2 to native nested JSON', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined; body: string }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === 'string' ? init.body : ''
      calls.push({ url, init, body })
      if (url.includes('/compatible-api/v1/reranks')) {
        return new Response(JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.96 },
            { index: 0, relevance_score: 0.21 },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        output: {
          results: [
            { index: 0, relevance_score: 0.88 },
            { index: 1, relevance_score: 0.14 },
          ],
        },
      }), { status: 200 })
    })

    const qwenProvider = createBailianRerankProvider(
      { region: 'singapore', model: 'qwen3-rerank' },
      async () => 'sk-test-rerank',
    )
    expect(qwenProvider.documentScope).toBe('knowledge-directory')
    const qwenScores = await qwenProvider.rerank('travel policy', ['doc zero', 'doc one'], 2)
    expect(qwenScores).toEqual([
      { index: 1, relevanceScore: 0.96 },
      { index: 0, relevanceScore: 0.21 },
    ])
    expect(calls[0]?.url).toBe('https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      model: 'qwen3-rerank',
      query: 'travel policy',
      documents: ['doc zero', 'doc one'],
      top_n: 2,
    })

    const gteProvider = createBailianRerankProvider(
      { region: 'beijing', model: 'gte-rerank-v2' },
      async () => 'sk-test-rerank',
    )
    const gteScores = await gteProvider.rerank('allowance limit', ['doc zero', 'doc one'], 2)
    expect(gteScores).toEqual([
      { index: 0, relevanceScore: 0.88 },
      { index: 1, relevanceScore: 0.14 },
    ])
    expect(calls[1]?.url).toBe('https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      model: 'gte-rerank-v2',
      input: {
        query: 'allowance limit',
        documents: ['doc zero', 'doc one'],
      },
      parameters: {
        top_n: 2,
        return_documents: false,
      },
    })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('enforces loopback-only endpoints and redirect: error for local rerankers', async () => {
    expect(() => resolveLocalRerankConfig({ endpoint: 'https://api.example.com/v1/rerank', model: 'bge-reranker' }))
      .toThrow(/本机环回/u)
    expect(() => resolveLocalRerankConfig({ endpoint: 'http://user:pw@127.0.0.1:8000/v1/rerank', model: 'bge-reranker' }))
      .toThrow(/凭据/u)

    const valid = resolveLocalRerankConfig({ endpoint: 'http://127.0.0.1:8000/v1/rerank', model: 'bge-reranker-v2-m3' })
    expect(valid).toEqual({ endpoint: 'http://127.0.0.1:8000/v1/rerank', model: 'bge-reranker-v2-m3' })
    if (valid === undefined) throw new Error('expected valid loopback config')

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.91 }],
    }), { status: 200 }))
    const localProvider = createLocalRerankProvider(valid)
    const ranked = await localProvider.rerank('query', ['candidate'], 1)
    expect(ranked).toEqual([{ index: 0, relevanceScore: 0.91 }])
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/v1/rerank',
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    )
  })

  it('promotes candidate #12 to #1 via 0.75*rerank + 0.25*rrf, re-assembles new Top-2 neighbors via raglite-neighbors, and degrades cleanly on 3.5s timeout', async () => {
    const workspaceRoot = join(tempDir, 'workspace')
    const stateDir = join(tempDir, 'state')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    let mode: 'promote' | 'timeout' | 'http503' = 'promote'
    const engine = createNodeRagliteEngine(
      join(stateDir, 'raglite.sqlite'),
      undefined,
      () => ({
        modelKey: 'mock:rerank-v1',
        rerank: async (_query, documents, _topN, signal) => {
          if (mode === 'http503') throw new Error('HTTP 503 Service Unavailable')
          if (mode === 'timeout') {
            return await new Promise((_, reject) => {
              signal?.addEventListener('abort', () => {
                reject(signal.reason instanceof Error ? signal.reason : new DOMException('Timed out', 'TimeoutError'))
              }, { once: true })
            })
          }
          return documents.map((doc, index) => ({
            index,
            relevanceScore: doc.includes('HIDDEN-TARGET-DOC-12') ? 0.99 : 0.02,
          }))
        },
      }),
    )

    const store = new RagliteWorkspaceStore(
      workspaceRoot,
      computeWorkspaceHash(workspaceRoot),
      stateDir,
      engine,
      { workspaceId: 'ws-rerank', chunkTargetChars: 300 },
    )

    for (let i = 1; i <= 14; i += 1) {
      const name = `doc-${String(i).padStart(2, '0')}.md`
      if (i === 12) {
        const longDoc = [
          `前置相邻背景段落 ALPHA-NEIGHBOR-BEFORE ${'补充说明句子。'.repeat(35)}`,
          `sharedkeyword HIDDEN-TARGET-DOC-12 关键结论片段与例外规则 ${'详细阐述句子。'.repeat(35)}`,
          `后续相邻背景段落 OMEGA-NEIGHBOR-AFTER ${'延伸上下文句子。'.repeat(35)}`,
        ].join('\n')
        await store.importOriginal(uploadBytes(new TextEncoder().encode(longDoc), name))
      } else {
        const body = `# 普通文档 ${i}\nsharedkeyword sharedkeyword sharedkeyword 普通说明段落 ${i}\n`
        await store.importOriginal(uploadBytes(new TextEncoder().encode(body), name))
      }
    }

    const promoted = await store.search('sharedkeyword 以及 例外', { topK: 5 })
    expect(promoted.reranked).toBe(true)
    expect(promoted.rerankDegraded).toBeUndefined()
    expect(promoted.hits[0]?.path).toBe('.avenlo/knowledge/doc-12.md')
    expect(promoted.hits[0]?.snippet).toContain('HIDDEN-TARGET-DOC-12')

    // Neighbor re-assembly must pull physical adjacent chunks of the newly promoted #1 hit (doc-12)!
    const neighborPaths = (promoted.supportingHits ?? []).map(hit => hit.path)
    expect(neighborPaths).toContain('.avenlo/knowledge/doc-12.md')
    expect((promoted.supportingHits ?? []).some(hit =>
      hit.snippet.includes('ALPHA-NEIGHBOR-BEFORE') || hit.snippet.includes('OMEGA-NEIGHBOR-AFTER'),
    )).toBe(true)

    const verified = await verifyRagliteSearch(
      store,
      'ws-rerank',
      promoted,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(verified.sourceVerificationFailed).toBeUndefined()
    expect(verified.hits[0]?.path).toBe('.avenlo/knowledge/doc-12.md')

    // HTTP 503 failure falls back cleanly to RRF with rerankDegraded: true
    mode = 'http503'
    const degradedHttp = await store.search('sharedkeyword', { topK: 5 })
    expect(degradedHttp.rerankDegraded).toBe(true)
    expect(degradedHttp.reranked).toBeUndefined()
    expect(degradedHttp.hits.length).toBe(5)

    // 3.5s timeout falls back cleanly to RRF with rerankDegraded: true
    mode = 'timeout'
    const degradedTimeout = await store.search('sharedkeyword', { topK: 5 })
    expect(degradedTimeout.rerankDegraded).toBe(true)
    expect(degradedTimeout.reranked).toBeUndefined()
    expect(degradedTimeout.hits.length).toBe(5)

    // Caller AbortSignal cancellation must STILL abort, never masquerade as rerankDegraded
    const callerAbort = new AbortController()
    callerAbort.abort(new DOMException('User cancelled search', 'AbortError'))
    await expect(store.search('sharedkeyword', { signal: callerAbort.signal })).rejects.toThrow()
  }, 20_000)

  it('never reuses bailianEmbedding.workspaceIds for bailianRerank and restricts cloud rerank to .avenlo/knowledge/', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-rerank-host-')))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', join(base, 'home'))
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-env-bailian-key')

    const wsPathA = join(base, 'ws-a')
    await mkdir(join(wsPathA, '.avenlo', 'knowledge'), { recursive: true })
    await writeFile(join(wsPathA, 'outside-project.md'), 'sharedterm project secret file\n', 'utf8')

    const workspaces = (): Workspace[] => [{
      id: WorkspaceId('ws-a'),
      path: wsPathA,
      title: 'Workspace A',
      createdAt: '',
      updatedAt: '',
      sessionIds: [SessionId('sess-a')],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    }]
    ctx.provide('workspaceRegistry', {
      list: workspaces,
      get: (id: WorkspaceId) => workspaces().find(ws => ws.id === id),
    } as Context['workspaceRegistry'])

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)

    const rerankRequests: Array<{ url: string; body: string }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === 'string' ? init.body : ''
      if (url.includes('rerank')) {
        rerankRequests.push({ url, body })
        return new Response(JSON.stringify({
          results: [{ index: 0, relevance_score: 0.95 }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 })
    })

    const fiber1 = ctx.plugin(raglitePlugin, {
      embeddingMode: 'bailian',
      bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: ['ws-a'] },
      rerankMode: 'bailian',
      bailianRerank: { region: 'beijing', model: 'qwen3-rerank', workspaceIds: [] },
    })
    await fiber1.await()
    await loop.create(SessionId('sess-a'), { provider: 'mock', model: 'mock' }, { cwd: wsPathA })

    const shared = ctx.connection.createSharedFetchHandler('/api')
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

    const mdBytes = new TextEncoder().encode('# 知识库文档\nsharedterm authorized library content\n')
    await shared.fetch(new Request('http://host/api/avenlo/knowledge/upload?workspaceId=ws-a&name=doc.md', {
      method: 'POST',
      body: Uint8Array.from(mdBytes).buffer,
      headers: { 'content-type': 'application/octet-stream' },
    }), ownerPeer)

    const unauthSearch = await remote.searchWorkspaceIndex('ws-a', 'sharedterm', undefined, AbortSignal.timeout(10_000))
    expect(unauthSearch.hits.length).toBeGreaterThan(0)
    expect(rerankRequests).toHaveLength(0)

    await fiber1.dispose()

    const fiber2 = ctx.plugin(raglitePlugin, {
      embeddingMode: 'lexical',
      rerankMode: 'bailian',
      bailianRerank: { region: 'beijing', model: 'qwen3-rerank', workspaceIds: ['ws-a'] },
    })
    await fiber2.await()
    const remote2 = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
    const authSearch = await remote2.searchWorkspaceIndex('ws-a', 'sharedterm', undefined, AbortSignal.timeout(10_000))
    expect(authSearch.reranked).toBe(true)
    expect(rerankRequests).toHaveLength(1)
    expect(rerankRequests[0]?.body).toContain('authorized library content')
    expect(rerankRequests[0]?.body).not.toContain('project secret file')
  })

  it('filters by formats and pathPrefix across both backends (raglite and ragflow)', async () => {
    const ragliteWork = join(tempDir, 'filter-raglite-work')
    const ragliteState = join(tempDir, 'filter-raglite-state')
    await mkdir(ragliteWork, { recursive: true })
    await mkdir(ragliteState, { recursive: true })
    const ragliteStore = new RagliteWorkspaceStore(
      ragliteWork,
      computeWorkspaceHash(ragliteWork),
      ragliteState,
      createNodeRagliteEngine(join(ragliteState, 'raglite.sqlite')),
      { workspaceId: 'ws-filter-rl' },
    )
    await ragliteStore.importOriginal(uploadBytes(buildTestPdf(['commonfiltertoken pdf page']), 'spec.pdf'))
    await ragliteStore.importOriginal(uploadBytes(buildTestXlsx([{ name: 'Sheet1', rows: [['Col', 'Val'], ['K', 'commonfiltertoken']] }]), 'table.xlsx'))
    await ragliteStore.importOriginal(uploadBytes(new TextEncoder().encode('commonfiltertoken markdown note'), 'notes.md'))

    expect((await ragliteStore.search('commonfiltertoken', { formats: ['xlsx'] })).hits.map(h => h.format)).toEqual(['xlsx'])
    expect((await ragliteStore.search('commonfiltertoken', { formats: ['pdf'] })).hits.map(h => h.format)).toEqual(['pdf'])
    expect((await ragliteStore.search('commonfiltertoken', { pathPrefix: '.avenlo/knowledge/notes.md' })).hits.map(h => h.path))
      .toEqual(['.avenlo/knowledge/notes.md'])

    const ragflowStore = new RagflowWorkspaceStore(
      '/repo/ragflow',
      'hash1234567890abcdef1234',
      async () => ({
        endpoint: 'http://127.0.0.1:9380',
        dataset: { id: 'ds-1', name: 'ds', chunkCount: 3 },
        validate: () => {},
        api: {
          retrieve: async () => [
            { id: 'c1', datasetId: 'ds-1', documentId: 'd1', documentName: 'report.pdf', content: 'ragflow match pdf', similarity: 0.9 },
            { id: 'c2', datasetId: 'ds-1', documentId: 'd2', documentName: 'metrics.xlsx', content: 'ragflow match xlsx', similarity: 0.85 },
            { id: 'c3', datasetId: 'ds-1', documentId: 'd3', documentName: 'readme.md', content: 'ragflow match text', similarity: 0.8 },
          ],
        } as never,
      }),
      10 * 1024 * 1024,
    )
    const ragflowFiltered = await ragflowStore.search('ragflow match', { formats: ['pdf', 'xlsx'] })
    expect(ragflowFiltered.hits.map(h => h.format)).toEqual(['pdf', 'xlsx'])
  })

  it('[P2-1] runs knowledge-directory Bailian rerank on mixed workspace indices when all hits are authorized and skips when any hit is outside', async () => {
    const stateDir = join(tempDir, 'mixed-rerank-state')
    await mkdir(stateDir, { recursive: true })
    const rerankCalls: Array<{ query: string; documents: readonly string[] }> = []
    const engine = createNodeRagliteEngine(
      join(stateDir, 'raglite.sqlite'),
      undefined,
      () => ({
        modelKey: 'bailian:qwen3-rerank',
        documentScope: 'knowledge-directory',
        rerank: async (query, documents) => {
          rerankCalls.push({ query, documents: [...documents] })
          return documents.map((doc, index) => ({
            index,
            relevanceScore: doc.includes('AUTHORIZED-WINNER') ? 0.98 : 0.15,
          }))
        },
      }),
    )

    const docAuthA = {
      path: '.avenlo/knowledge/policy-a.md',
      sha256: '1'.repeat(64),
      format: 'text' as const,
      chunks: [{ text: 'authonlytoken baseline overview paragraph for company handbook' }],
    }
    const docAuthB = {
      path: '.avenlo/knowledge/policy-b.md',
      sha256: '2'.repeat(64),
      format: 'text' as const,
      chunks: [{ text: 'authonlytoken AUTHORIZED-WINNER decisive exception clause and sharedmixedtoken' }],
    }
    const docWorkspaceOutside = {
      path: 'src/private-workspace-notes.md',
      sha256: '3'.repeat(64),
      format: 'text' as const,
      chunks: [{ text: 'sharedmixedtoken PRIVATE-WORKSPACE-SECRET never send to cloud rerank' }],
    }
    await engine.replace(docAuthA)
    await engine.replace(docAuthB)
    await engine.replace(docWorkspaceOutside)

    const mixedActive = [
      { path: docAuthA.path, sha256: docAuthA.sha256 },
      { path: docAuthB.path, sha256: docAuthB.sha256 },
      { path: docWorkspaceOutside.path, sha256: docWorkspaceOutside.sha256 },
    ]

    // 1. All matching hits come from authorized .avenlo/knowledge/ -> Bailian rerank MUST execute!
    const authorizedOutcome = await engine.searchWithMode!('authonlytoken', mixedActive, 2)
    expect(authorizedOutcome.reranked).toBe(true)
    expect(rerankCalls).toHaveLength(1)
    expect(authorizedOutcome.hits[0]?.path).toBe('.avenlo/knowledge/policy-b.md')
    expect(rerankCalls[0]?.documents.join('\n')).not.toContain('PRIVATE-WORKSPACE-SECRET')

    // 2. Query matching ANY regular workspace file outside .avenlo/knowledge/ -> MUST skip cloud rerank!
    rerankCalls.length = 0
    const mixedHitOutcome = await engine.searchWithMode!('sharedmixedtoken', mixedActive, 5)
    expect(mixedHitOutcome.reranked).toBeUndefined()
    expect(rerankCalls).toHaveLength(0)
    expect(mixedHitOutcome.hits.some(hit => hit.path === 'src/private-workspace-notes.md')).toBe(true)

    await engine.close?.()
  })
})
