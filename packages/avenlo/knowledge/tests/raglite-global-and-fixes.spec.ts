import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { CodfishIndexIdentityError } from '../src/codfish/index.ts'
import { configuredKnowledgeServices } from '../src/host.ts'
import { createLocalPdfOcr } from '../src/local-pdf-ocr.ts'
import * as plugin from '../src/raglite.ts'
import { createRagliteLibraryManager, fuseMultiLibraryHits } from '../src/raglite/multi-access.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { BoundedWorkspaceStores } from '../src/store-lru.ts'
import { buildTestPdf } from './fixtures.ts'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

function executeKbTool(ctx: Context, agent: Agent, name: string, args: Record<string, unknown>) {
  return ctx.tools.execute({
    name,
    arguments: args,
    agent,
    signal: AbortSignal.timeout(20_000),
    callId: ToolCallId(name),
  })
}

function makeWorkspace(id: string, path: string, title: string, sessionIds: SessionId[]): Workspace {
  return {
    id: WorkspaceId(id),
    path,
    title,
    createdAt: '',
    updatedAt: '',
    sessionIds,
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }
}

describe('RAGLite global access, registry deletion sentinel, Bailian isolation, and LRU/fusion fixes', () => {
  it('allows workspace-free global & cwd-only sessions to read global libraries while preserving security boundaries', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-global-access-')))
    const homeDir = join(base, 'home')
    const wsA = join(base, 'a')
    await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA)])
    vi.stubEnv('DSH_HOME', homeDir)

    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      closeRagliteDatabases()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })

    const workspaces: Workspace[] = [
      makeWorkspace('a', wsA, 'Alpha', [SessionId('ws-sess')]),
    ]
    ctx.provide('workspaceRegistry', {
      list: () => workspaces,
      get: (id: WorkspaceId) => workspaces.find(ws => ws.id === id),
    } as Context['workspaceRegistry'])

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

    const shared = ctx.connection.createSharedFetchHandler('/api')
    const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

    // Index a PDF inside Workspace A.
    const pdf = buildTestPdf(['Global Access Handbook', 'Token CRYSTAL-808 appears on page 2.'])
    const digest = sha256(pdf)
    const uploadQuery = new URLSearchParams({ workspaceId: 'a', name: 'global-handbook.pdf' })
    const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery}`, {
      method: 'POST',
      body: Uint8Array.from(pdf).buffer,
      headers: { 'content-type': 'application/octet-stream' },
    }), owner)
    expect(uploadResp.status).toBe(200)
    const uploadJson = await uploadResp.json() as {
      ok: boolean
      value?: { file: { revisionId: string; libraryId: string } }
    }
    const libraryId = uploadJson.value?.file.libraryId ?? ''
    const revisionId = uploadJson.value?.file.revisionId ?? ''
    expect(libraryId).toBeTruthy()
    expect(revisionId).toBeTruthy()

    // Switch to a brand-new conversation with NO workspace open!
    const globalSid = SessionId('global-sess')
    const globalAgent = await loop.create(globalSid, { provider: 'mock', model: 'mock' })
    const assembled = await ctx.systemPrompt.assemble({ agent: globalAgent, scope: globalAgent })
    const manifestText = assembled.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? ''
    expect(manifestText).toContain('<workspace_knowledge>')
    expect(manifestText).toContain('.avenlo/knowledge/global-handbook.pdf')

    const statusTool = await executeKbTool(ctx, globalAgent, 'avenlo_kb_status', {})
    expect(statusTool.isError).toBe(false)
    expect(JSON.parse((statusTool.content[0] as { type: string; text: string }).text)).toMatchObject({
      raglite: true,
      indexedFileCount: 1,
      workspaceRoot: '',
    })

    const searchTool = await executeKbTool(ctx, globalAgent, 'avenlo_kb_search', { query: 'CRYSTAL-808' })
    expect(searchTool.isError).toBe(false)
    expect(JSON.stringify(searchTool.content)).toContain('CRYSTAL-808')
    expect(searchTool.meta).toMatchObject({
      avenloKnowledgeCitations: [{
        workspaceId: '',
        libraryId,
        path: '.avenlo/knowledge/global-handbook.pdf',
        sha256: digest,
        revisionId,
        page: 2,
        format: 'pdf',
      }],
    })

    const readTool = await executeKbTool(ctx, globalAgent, 'avenlo_kb_read', {
      path: '.avenlo/knowledge/global-handbook.pdf',
      expected_sha256: digest,
      expected_revision_id: revisionId,
      library_id: libraryId,
      page: 2,
    })
    expect(readTool.isError).toBe(false)
    expect(readTool.meta).toMatchObject({
      avenloKnowledgeCitations: [{
        workspaceId: '',
        libraryId,
        path: '.avenlo/knowledge/global-handbook.pdf',
        page: 2,
      }],
    })

    const syncTool = await executeKbTool(ctx, globalAgent, 'avenlo_kb_sync', {})
    expect(syncTool.isError).toBe(false)

    // UI Remote endpoints work in global mode!
    const remoteStatus = await remote.status(globalSid, AbortSignal.timeout(10_000))
    expect(remoteStatus).toMatchObject({ raglite: true, indexedFileCount: 1, workspaceRoot: '' })

    const remoteSearch = await remote.searchIndex(globalSid, 'CRYSTAL-808', undefined, AbortSignal.timeout(10_000))
    expect(remoteSearch.hits).toHaveLength(1)
    expect(remoteSearch.avenloKnowledgeCitations).toMatchObject([{ workspaceId: '', libraryId }])

    const remoteSync = await remote.sync(globalSid, AbortSignal.timeout(10_000))
    expect(remoteSync.indexedFileCount).toBe(1)

    // Opening PDF without workspaceId works for authenticated global session, and rejects unknown/forged sessionId.
    const openParams = new URLSearchParams({
      libraryId,
      path: '.avenlo/knowledge/global-handbook.pdf',
      sha256: digest,
      revisionId,
      sessionId: globalSid,
    })
    const okOpen = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${openParams}`), owner)
    expect(okOpen.status).toBe(200)

    const forgedParams = new URLSearchParams({
      libraryId,
      path: '.avenlo/knowledge/global-handbook.pdf',
      sha256: digest,
      revisionId,
      sessionId: 'forged-unknown-session',
    })
    const forgedResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${forgedParams}`), owner)
    expect(forgedResp.status).toBe(403)

    // Unknown session still rejected on remote.status.
    await expect(remote.status('non-existent-session', AbortSignal.timeout(5_000))).rejects.toThrow(/存活的根会话/)

    // Cold historical session present in SessionStore (no live Agent) still reads global libraries!
    const coldSid = SessionId('cold-history-sess')
    ctx.sessions.create(coldSid)
    const coldStatus = await remote.status(coldSid, AbortSignal.timeout(5_000))
    expect(coldStatus).toMatchObject({ raglite: true, indexedFileCount: 1 })
    const coldOpenParams = new URLSearchParams({
      libraryId,
      path: '.avenlo/knowledge/global-handbook.pdf',
      sha256: digest,
      revisionId,
      sessionId: coldSid,
    })
    expect((await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${coldOpenParams}`), owner)).status).toBe(200)

    // Multi-workspace ambiguity STILL rejects cleanly even in RAGLite mode!
    workspaces[0] = makeWorkspace('a', wsA, 'Alpha', [...workspaces[0]!.sessionIds, globalSid])
    workspaces.push(makeWorkspace('b', wsA, 'DuplicateWS', [globalSid]))
    await expect(remote.status(globalSid, AbortSignal.timeout(5_000))).rejects.toThrow(/歧义/)
  })

  it('does not recreate a deleted last library on subsequent workspaceLibraries/listLibraries/forGlobal calls', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-no-zombie-')))
    const homeDir = join(base, 'home')
    const wsA = join(base, 'a')
    await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA)])
    vi.stubEnv('DSH_HOME', homeDir)

    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      closeRagliteDatabases()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })

    const workspaces: Workspace[] = [makeWorkspace('a', wsA, 'Alpha', [])]
    ctx.provide('workspaceRegistry', {
      list: () => workspaces,
      get: (id: WorkspaceId) => workspaces.find(ws => ws.id === id),
    } as Context['workspaceRegistry'])

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
    const initial = await remote.workspaceLibraries('a', AbortSignal.timeout(10_000))
    expect(initial.libraries).toHaveLength(1)
    const onlyId = initial.libraries[0]!.id

    await remote.deleteLibrary(onlyId, AbortSignal.timeout(10_000))
    expect(await remote.listLibraries(AbortSignal.timeout(10_000))).toEqual([])
    const afterDeleteBinding = await remote.workspaceLibraries('a', AbortSignal.timeout(10_000))
    expect(afterDeleteBinding.libraries).toEqual([])
    expect(afterDeleteBinding.attachedLibraryIds).toEqual([])
    expect(afterDeleteBinding.defaultLibraryId).toBeNull()

    // Explicit creation after deleting all libraries works and re-attaches in global mode.
    const fresh = await remote.createLibrary('新建资料库', AbortSignal.timeout(10_000))
    const afterCreate = await remote.workspaceLibraries('a', AbortSignal.timeout(10_000))
    expect(afterCreate.libraries.map(l => l.id)).toEqual([fresh.id])
    expect(afterCreate.attachedLibraryIds).toEqual([fresh.id])
  })

  it('never falls through from unauthorized Bailian embedding to localEmbedding and preserves Bailian vectors on global sync', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-bailian-iso-')))
    const homeDir = join(base, 'home')
    const wsA = join(base, 'a')
    const wsB = join(base, 'b')
    await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA), mkdir(wsB)])
    vi.stubEnv('DSH_HOME', homeDir)
    vi.stubEnv('DASHSCOPE_API_KEY', 'synthetic-dashscope-key')

    const localCalls: string[] = []
    const fetchSpy = vi.fn<typeof globalThis.fetch>(async (input, request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('127.0.0.1')) {
        localCalls.push(url)
        throw new Error('localEmbedding MUST NOT be called when embeddingMode is bailian!')
      }
      const parsed = typeof request?.body === 'string' ? JSON.parse(request.body) as { model?: string; input?: unknown[] } : {}
      const list = Array.isArray(parsed.input) ? parsed.input : []
      const vec = Array.from({ length: 1024 }, () => 0.125)
      return Response.json({
        model: parsed.model ?? 'text-embedding-v4',
        data: list.map((_, index) => ({ index, embedding: vec })),
      })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      closeRagliteDatabases()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })

    const workspaces: Workspace[] = [
      makeWorkspace('a', wsA, 'Consented', [SessionId('s-a')]),
      makeWorkspace('b', wsB, 'Unconsented', [SessionId('s-b')]),
    ]
    ctx.provide('workspaceRegistry', {
      list: () => workspaces,
      get: (id: WorkspaceId) => workspaces.find(ws => ws.id === id),
    } as Context['workspaceRegistry'])

    const bailianCfg = {
      embeddingMode: 'bailian' as const,
      bailianEmbedding: { region: 'beijing' as const, model: 'text-embedding-v4' as const, workspaceIds: ['a'] },
      localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'nomic-embed-text' },
    }
    const services = configuredKnowledgeServices(ctx, bailianCfg, createLocalPdfOcr)
    expect(services.embedding(wsB, 'b')).toBeUndefined()
    expect(services.embedding('', '__no_workspace__')).toBeUndefined()
    expect(services.embedding(wsA, 'a')).toBeDefined()

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(plugin, bailianCfg).await()

    const shared = ctx.connection.createSharedFetchHandler('/api')
    const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

    const uploadQuery = new URLSearchParams({ workspaceId: 'a', name: 'vector-doc.md' })
    const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery}`, {
      method: 'POST',
      body: '# Bailian Vector Protected\n\nSecret semantic clause.',
      headers: { 'content-type': 'application/octet-stream' },
    }), owner)
    expect(uploadResp.status).toBe(200)

    const unconsentedSid = SessionId('s-b')
    await loop.create(unconsentedSid, { provider: 'mock', model: 'mock' }, { cwd: wsB })
    const globalSid = SessionId('s-global')
    await loop.create(globalSid, { provider: 'mock', model: 'mock' })
    await remote.sync(unconsentedSid, AbortSignal.timeout(10_000))
    await remote.sync(globalSid, AbortSignal.timeout(10_000))
    expect(localCalls).toEqual([])

    // Bailian embeddingModelKey must still be intact after unconsented/global syncs.
    const filesAfterSync = await remote.workspaceFiles('a', 0, 20, AbortSignal.timeout(10_000))
    expect(filesAfterSync.items[0]?.embeddingModelKey).toContain('text-embedding-v4')
  })

  it('guards non-evictable stores in LRU, renames in-place without closing workers, and merges multi-library search with RRF', async () => {
    // 1. Store LRU respects isEvictable().
    const closed: string[] = []
    let busy = true
    const lru = new BoundedWorkspaceStores<{ close(): void; isEvictable(): boolean }>(2)
    lru.getOrCreate('k1', { workspaceRoot: '/k1', workspaceId: 'k1' }, () => ({
      close: () => closed.push('k1'),
      isEvictable: () => !busy,
    }))
    lru.getOrCreate('k2', { workspaceRoot: '/k2', workspaceId: 'k2' }, () => ({
      close: () => closed.push('k2'),
      isEvictable: () => true,
    }))
    lru.getOrCreate('k3', { workspaceRoot: '/k3', workspaceId: 'k3' }, () => ({
      close: () => closed.push('k3'),
      isEvictable: () => true,
    }))
    expect(closed).toEqual(['k2'])
    busy = false
    lru.getOrCreate('k4', { workspaceRoot: '/k4', workspaceId: 'k4' }, () => ({
      close: () => closed.push('k4'),
      isEvictable: () => true,
    }))
    expect(closed).toEqual(['k2', 'k1'])

    // 2. Multi-library fusion + fault isolation + in-place rename without close().
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-fusion-')))
    onTestFinished(async () => {
      await rm(base, { recursive: true, force: true })
    })
    const ctx = new Context()
    const stores = new BoundedWorkspaceStores<RagliteWorkspaceStore>(8)
    const createdStores = new Map<string, RagliteWorkspaceStore>()
    const closeSpies: Array<{ readonly mock: { readonly calls: readonly unknown[] } }> = []
    const mgr = createRagliteLibraryManager(
      ctx,
      stores,
      (record, directory) => {
        const store = new RagliteWorkspaceStore(
          '',
          record.id,
          directory,
          createNodeRagliteEngine(directory),
          { workspaceId: record.id, libraryId: record.id, libraryName: record.name, allowCrossWorkspace: true },
        )
        createdStores.set(record.id, store)
        closeSpies.push(vi.spyOn(store, 'close'))
        return store
      },
      base,
    )
    onTestFinished(async () => {
      mgr.clearWorkspaceViews()
      await stores.closeAll()
      closeRagliteDatabases()
    })

    const libA = await mgr.libraries.createLibrary('词法库')
    const libB = await mgr.libraries.createLibrary('故障库')
    const libC = await mgr.libraries.createLibrary('语义库')

    const access = mgr.forWorkspace(base, 'hash-ws', 'ws-1', 'Workspace One')
    await access.status()
    const instA = createdStores.get(libA.id)!
    const instB = createdStores.get(libB.id)!
    const instC = createdStores.get(libC.id)!

    vi.spyOn(instA, 'search').mockResolvedValue({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 2,
      retrievalMode: 'lexical',
      hits: [
        { libraryId: libA.id, libraryName: '词法库', path: '.avenlo/knowledge/a1.md', format: 'text', score: 25, snippet: 'a1', sha256: 'a'.repeat(64) },
        { libraryId: libA.id, libraryName: '词法库', path: '.avenlo/knowledge/a2.md', format: 'text', score: 20, snippet: 'a2', sha256: 'a'.repeat(64) },
      ],
    })
    vi.spyOn(instB, 'search').mockRejectedValue(new Error('synthetic broken sqlite'))
    vi.spyOn(instC, 'search').mockResolvedValue({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 1,
      retrievalMode: 'hybrid',
      hits: [
        { libraryId: libC.id, libraryName: '语义库', path: '.avenlo/knowledge/c1.md', format: 'text', score: 0.016, snippet: 'c1', sha256: 'c'.repeat(64) },
      ],
    })

    const merged = await access.search('query', { topK: 3 })
    expect(merged.workspaceRoot).toBe(base)
    // Both rank-0 hits (a1 and c1) must precede rank-1 a2 despite a2's raw BM25F score (20) > c1's raw RRF (0.016)!
    expect(new Set(merged.hits.slice(0, 2).map(hit => hit.path))).toEqual(new Set([
      '.avenlo/knowledge/a1.md',
      '.avenlo/knowledge/c1.md',
    ]))
    expect(merged.hits[2]?.path).toBe('.avenlo/knowledge/a2.md')

    // Single-target search keeps caller's workspaceRoot.
    const singleRes = await access.search('query', { libraryId: libC.id, topK: 3 })
    expect(singleRes.workspaceRoot).toBe(base)

    // Renaming libA must NOT invoke close() on the active store and updates libraryName in-place cleanly.
    const spyCountBefore = closeSpies.map(spy => spy.mock.calls.length)
    await mgr.libraries.renameLibrary(libA.id, '新词法库')
    expect(closeSpies.map(spy => spy.mock.calls.length)).toEqual(spyCountBefore)
    const afterRename = await access.status()
    expect(afterRename.libraries?.find(item => item.id === libA.id)?.name).toBe('新词法库')
  })

  it('routes cwd-only sessions without workspaceRegistry to global libraries', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-cwd-only-')))
    const homeDir = join(base, 'home')
    const standaloneCwd = join(base, 'standalone-cwd')
    await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(standaloneCwd)])
    vi.stubEnv('DSH_HOME', homeDir)

    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      closeRagliteDatabases()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

    const shared = ctx.connection.createSharedFetchHandler('/api')
    const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
    const createdLib = await remote.createLibrary('全局CWD库', AbortSignal.timeout(10_000))
    const query = new URLSearchParams({ libraryId: createdLib.id, name: 'cwd-doc.md' })
    const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${query}`, {
      method: 'POST',
      body: '# Standalone CWD Doc\n\nToken JADE-515 found globally.',
      headers: { 'content-type': 'application/octet-stream' },
    }), owner)
    expect(uploadResp.status).toBe(200)

    const sid = SessionId('cwd-only-sess')
    const cwdAgent = await loop.create(sid, { provider: 'mock', model: 'mock' }, { cwd: standaloneCwd })
    const assembled = await ctx.systemPrompt.assemble({ agent: cwdAgent, scope: cwdAgent })
    const manifestText = assembled.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? ''
    expect(manifestText).toContain('cwd-doc.md')

    const toolRes = await executeKbTool(ctx, cwdAgent, 'avenlo_kb_search', { query: 'JADE-515' })
    expect(toolRes.isError).toBe(false)
    expect(JSON.stringify(toolRes.content)).toContain('JADE-515')
    const uiStatus = await remote.status(sid, AbortSignal.timeout(10_000))
    expect(uiStatus).toMatchObject({ raglite: true, indexedFileCount: 1, workspaceRoot: '' })
  })

  it('prevents ultra-weak rank-0 hits from outranking strong hits across libraries and rethrows fatal/zero-hit errors', async () => {
    const fused = fuseMultiLibraryHits([
      {
        workspaceRoot: '',
        autoSynced: false,
        retrievalMode: 'hybrid',
        reranked: true,
        hits: [{
          libraryId: 'lib-weak',
          path: '.avenlo/knowledge/weak.pdf',
          format: 'pdf',
          sha256: '0'.repeat(64),
          score: 0.0001,
          snippet: 'weak match',
        }],
        totalHits: 1,
      },
      {
        workspaceRoot: '',
        autoSynced: false,
        retrievalMode: 'hybrid',
        reranked: true,
        hits: [
          {
            libraryId: 'lib-strong',
            path: '.avenlo/knowledge/strong-1.pdf',
            format: 'pdf',
            sha256: '1'.repeat(64),
            score: 0.95,
            snippet: 'strong match 1',
          },
          {
            libraryId: 'lib-strong',
            path: '.avenlo/knowledge/strong-2.pdf',
            format: 'pdf',
            sha256: '2'.repeat(64),
            score: 0.90,
            snippet: 'strong match 2',
          },
        ],
        totalHits: 2,
      },
    ], 5)
    expect(fused.map(hit => hit.path)).toEqual([
      '.avenlo/knowledge/strong-1.pdf',
      '.avenlo/knowledge/strong-2.pdf',
      '.avenlo/knowledge/weak.pdf',
    ])

    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-multi-fixes-')))
    const ctx = new Context()
    const wsDir = join(base, 'ws')
    await mkdir(wsDir, { recursive: true })
    const stores = new BoundedWorkspaceStores<RagliteWorkspaceStore>(4)
    onTestFinished(async () => {
      await stores.closeAll()
      closeRagliteDatabases()
      await rm(base, { recursive: true, force: true })
    })

    const mgr = createRagliteLibraryManager(
      ctx,
      stores,
      (record, dir) => new RagliteWorkspaceStore('', record.id, dir, createNodeRagliteEngine(dir), {
        allowCrossWorkspace: true,
        workspaceId: record.id,
        libraryId: record.id,
        libraryName: record.name,
      }),
      join(base, 'raglite'),
    )
    const lib1 = await mgr.libraries.createLibrary('Alpha Lib')
    const lib2 = await mgr.libraries.createLibrary('Beta Lib')
    await mgr.libraries.setWorkspaceLibraries('ws1', [lib1.id, lib2.id], lib1.id, wsDir, 'WS1')

    // Cache lib1 & lib2, then rename lib1 via registry and verify cache hit syncs libraryName.
    const cachedLib1 = await mgr.libraries.forLibrary(lib1.id)
    expect(cachedLib1.name).toBe('Alpha Lib')
    await mgr.libraries.forLibrary(lib2.id)
    await mgr.registry.renameLibrary(lib1.id, 'Alpha Renamed')
    await mgr.libraries.forLibrary(lib1.id)
    expect((await mgr.forWorkspace(wsDir, 'hash-ws1', 'ws1', 'WS1').status()).libraries).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: lib1.id, name: 'Alpha Renamed' })]),
    )

    // Propagate bailianEmbeddingFailed across multi-library search and rethrow errors when sibling returns 0 hits.
    const store1 = stores.values().find(item => item.workspaceHash === lib1.id)!
    const store2 = stores.values().find(item => item.workspaceHash === lib2.id)!
    const search1Spy = vi.spyOn(store1, 'search').mockResolvedValueOnce({
      workspaceRoot: '',
      autoSynced: false,
      hits: [],
      totalHits: 0,
      bailianEmbeddingFailed: true,
    })
    const search2Spy = vi.spyOn(store2, 'search').mockResolvedValueOnce({
      workspaceRoot: '',
      autoSynced: false,
      hits: [{
        libraryId: lib2.id,
        path: '.avenlo/knowledge/beta.pdf',
        format: 'pdf',
        sha256: '3'.repeat(64),
        score: 0.9,
        snippet: 'beta hit',
      }],
      totalHits: 1,
    })
    const access = mgr.forWorkspace(wsDir, 'hash-ws1', 'ws1', 'WS1')
    const multiRes = await access.search('beta')
    expect(multiRes.bailianEmbeddingFailed).toBe(true)
    expect(multiRes.hits).toHaveLength(1)

    search1Spy.mockResolvedValueOnce({ workspaceRoot: '', autoSynced: false, hits: [], totalHits: 0 })
    search2Spy.mockRejectedValueOnce(new Error('transient io failure'))
    await expect(access.search('beta')).rejects.toThrow('transient io failure')

    search1Spy.mockResolvedValueOnce({
      workspaceRoot: '',
      autoSynced: false,
      hits: [{
        libraryId: lib1.id,
        path: '.avenlo/knowledge/alpha.pdf',
        format: 'pdf',
        sha256: '4'.repeat(64),
        score: 0.8,
        snippet: 'alpha hit',
      }],
      totalHits: 1,
    })
    search2Spy.mockRejectedValueOnce(new CodfishIndexIdentityError())
    await expect(access.search('alpha')).rejects.toThrow(CodfishIndexIdentityError)

    // Delete lib2 and verify deletedLibraries tombstone prevents resurrection from stale record.
    await mgr.libraries.deleteLibrary(lib2.id)
    vi.spyOn(mgr.registry, 'getLibrary').mockResolvedValueOnce({
      ...lib2,
      storageDir: join(base, 'raglite', lib2.id),
      createdAt: '',
      updatedAt: '',
    })
    await expect(mgr.libraries.forLibrary(lib2.id)).rejects.toThrow('已删除或不可用')
    expect(stores.values().some(item => item.workspaceHash === lib2.id)).toBe(false)
  })
})
