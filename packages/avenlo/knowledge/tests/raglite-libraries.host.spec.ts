import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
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
import * as plugin from '../src/raglite.ts'
import { legacyWorkspaceStorageDir } from '../src/raglite/registry.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf } from './fixtures.ts'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

function executeKbTool(ctx: Context, agent: Agent, name: string, args: Record<string, unknown>) {
  return ctx.tools.execute({
    name,
    arguments: args,
    agent,
    signal: AbortSignal.timeout(20000),
    callId: ToolCallId(name),
  })
}

function buildMemoryUpload(name: string, bytes: Uint8Array): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }),
    signal: new AbortController().signal,
    validateWorkspace: vi.fn(async () => {}),
    reportIncomplete: vi.fn(),
  }
}

it('adopts legacy workspace index in place with zero re-indexing, shares across workspaces, and revokes detached originals', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-libs-')))
  const homeDir = join(base, 'home')
  const wsA = join(base, 'a')
  const wsB = join(base, 'b')
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA), mkdir(wsB)])

  // Pre-seed a legacy SHA-256 directory before mounting the plugin.
  const legacyPdf = buildTestPdf(['Legacy Header', 'Zero reindex token MARIGOLD-912.'])
  const legacySha = sha256(legacyPdf)
  const legacyStorageName = legacyWorkspaceStorageDir('a', wsA)
  const legacyStorageDir = join(homeDir, 'avenlo', 'raglite', legacyStorageName)
  await mkdir(legacyStorageDir, { recursive: true })
  const seedStore = new RagliteWorkspaceStore(
    wsA,
    computeWorkspaceHash(wsA),
    legacyStorageDir,
    createNodeRagliteEngine(legacyStorageDir),
    { workspaceId: 'a' },
  )
  const seededReceipt = await seedStore.importOriginal(buildMemoryUpload('legacy.pdf', legacyPdf))
  expect(seededReceipt.file?.status).toBe('indexed')
  const legacyRevisionId = seededReceipt.file?.revisionId
  expect(legacyRevisionId).toBeDefined()
  closeRagliteDatabases()
  const sqliteStatBefore = await stat(join(legacyStorageDir, 'raglite-sqlite-v1.sqlite'))

  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', homeDir)

  const memberships = new Map([['a', ['first']], ['b', ['second']]])
  const workspaces = (): Workspace[] => [...memberships].map(([id, sessions]) => ({
    id: WorkspaceId(id),
    path: join(base, id),
    title: id === 'a' ? 'Alpha' : 'Beta',
    createdAt: '',
    updatedAt: '',
    sessionIds: sessions.map(sid => SessionId(sid)),
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }))
  ctx.provide('workspaceRegistry', {
    list: workspaces,
    get: (id: WorkspaceId) => workspaces().find(ws => ws.id === id),
  } as Context['workspaceRegistry'])

  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

  await loop.create(SessionId('first'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
  const agentB = await loop.create(SessionId('second'), { provider: 'mock', model: 'mock' }, { cwd: wsB })
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

  // Legacy index is adopted in place without re-indexing or creating duplicate libraries.
  const initialLibs = await remote.listLibraries(AbortSignal.timeout(10000))
  const adopted = initialLibs.find(lib => lib.indexedFileCount === 1)
  expect(adopted).toBeDefined()
  if (adopted === undefined) throw new Error('expected adopted legacy library')
  expect(adopted.name).toBe('Alpha')
  expect(await remote.libraryFiles(adopted.id, 0, 25, AbortSignal.timeout(10000))).toMatchObject({
    total: 1,
    items: [{ path: '.avenlo/knowledge/legacy.pdf', status: 'indexed', sha256: legacySha, libraryId: adopted.id }],
  })
  const ragliteEntries = await readdir(join(homeDir, 'avenlo', 'raglite'))
  expect(ragliteEntries).toContain(legacyStorageName)
  expect(ragliteEntries).not.toContain('libraries')
  const sqliteStatAfter = await stat(join(legacyStorageDir, 'raglite-sqlite-v1.sqlite'))
  expect(sqliteStatAfter.ino).toBe(sqliteStatBefore.ino)

  // Create a standalone library without a workspace, upload directly to it, then rename.
  const created = await remote.createLibrary('Algorithms', AbortSignal.timeout(10000))
  expect(created.name).toBe('Algorithms')
  const algoPdf = buildTestPdf(['Divide and Conquer', 'Master theorem token QUICKSORT-404.'])
  const algoSha = sha256(algoPdf)
  const uploadQuery = new URLSearchParams({ libraryId: created.id, name: 'algo.pdf' })
  const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery.toString()}`, {
    method: 'POST',
    body: Uint8Array.from(algoPdf).buffer,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  const uploadJson = await uploadResp.json() as { ok: boolean; value?: { file: { status: string; sha256: string; revisionId: string } } }
  expect(uploadJson).toMatchObject({ ok: true, value: { file: { status: 'indexed', sha256: algoSha } } })

  const renamed = await remote.renameLibrary(created.id, '分治与归并', AbortSignal.timeout(10000))
  expect(renamed.name).toBe('分治与归并')

  // Mount BOTH libraries onto workspace b (default = renamed standalone library).
  const bindingB = await remote.setWorkspaceLibraries('b', [adopted.id, created.id], created.id, AbortSignal.timeout(10000))
  expect(bindingB.attachedLibraryIds).toEqual([adopted.id, created.id])
  expect(bindingB.defaultLibraryId).toBe(created.id)

  const searchLegacyFromB = await executeKbTool(ctx, agentB, 'avenlo_kb_search', { query: 'MARIGOLD-912' })
  expect(JSON.stringify(searchLegacyFromB.content)).toContain('MARIGOLD-912')
  expect(searchLegacyFromB.meta).toMatchObject({
    avenloKnowledgeCitations: [{
      workspaceId: 'b',
      libraryId: adopted.id,
      libraryName: 'Alpha',
      path: '.avenlo/knowledge/legacy.pdf',
      sha256: legacySha,
      page: 2,
      format: 'pdf',
    }],
  })
  const searchAlgoFromB = await executeKbTool(ctx, agentB, 'avenlo_kb_search', { query: 'QUICKSORT-404' })
  expect(JSON.stringify(searchAlgoFromB.content)).toContain('QUICKSORT-404')
  expect(searchAlgoFromB.meta).toMatchObject({
    avenloKnowledgeCitations: [{
      workspaceId: 'b',
      libraryId: created.id,
      libraryName: '分治与归并',
      path: '.avenlo/knowledge/algo.pdf',
      sha256: algoSha,
      page: 2,
      format: 'pdf',
    }],
  })

  // Opening attached PDF from workspace b succeeds with HTTP 200 and exact bytes.
  const openAttachedQuery = new URLSearchParams({
    workspaceId: 'b',
    libraryId: adopted.id,
    path: '.avenlo/knowledge/legacy.pdf',
    sha256: legacySha,
    revisionId: legacyRevisionId ?? '',
    sessionId: 'second',
  })
  const openedAttached = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${openAttachedQuery.toString()}`), owner)
  expect(openedAttached.status).toBe(200)
  expect(new Uint8Array(await openedAttached.arrayBuffer())).toEqual(Uint8Array.from(legacyPdf))

  // Detach adopted library from workspace b -> original PDF access through workspace b is immediately revoked.
  const updatedB = await remote.setWorkspaceLibraries('b', [created.id], created.id, AbortSignal.timeout(10000))
  expect(updatedB.attachedLibraryIds).toEqual([created.id])
  const revoked = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${openAttachedQuery.toString()}`), owner)
  expect([403, 404]).toContain(revoked.status)

  // Delete standalone library -> removed from catalog and from workspace b's attached libraries.
  await remote.deleteLibrary(created.id, AbortSignal.timeout(10000))
  const afterDeleteLibs = await remote.listLibraries(AbortSignal.timeout(10000))
  expect(afterDeleteLibs.some(lib => lib.id === created.id)).toBe(false)
  const afterDeleteBinding = await remote.workspaceLibraries('b', AbortSignal.timeout(10000))
  expect(afterDeleteBinding.attachedLibraryIds).not.toContain(created.id)
})

it('exposes embeddingModelKey on fileDetail when indexed with Bailian vector embeddings', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-vec-')))
  const homeDir = join(base, 'home')
  const wsA = join(base, 'a')
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA)])

  const ctx = new Context()
  const vectorRow = Array.from({ length: 1024 }, () => 0.25)
  const fetchSpy = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
    const parsed = typeof request?.body === 'string' ? JSON.parse(request.body) as { model?: string; input?: unknown[] } : {}
    const input = Array.isArray(parsed.input) ? parsed.input : []
    return Response.json({
      model: parsed.model ?? 'text-embedding-v4',
      data: input.map((_item, index) => ({ index, embedding: vectorRow })),
    })
  })
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubEnv('DSH_HOME', homeDir)
  vi.stubEnv('DASHSCOPE_API_KEY', 'synthetic-dashscope-key')

  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })

  const workspace: Workspace = {
    id: WorkspaceId('a'),
    path: wsA,
    title: 'VectorWS',
    createdAt: '',
    updatedAt: '',
    sessionIds: [SessionId('s1')],
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }
  ctx.provide('workspaceRegistry', {
    list: () => [workspace],
    get: (id: WorkspaceId) => (id === WorkspaceId('a') ? workspace : undefined),
  } as Context['workspaceRegistry'])

  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, {
    embeddingMode: 'bailian',
    bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: ['a'] },
  }).await()

  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

  const query = new URLSearchParams({ workspaceId: 'a', name: 'notes.md' })
  const response = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${query.toString()}`, {
    method: 'POST',
    body: '# Vectorized Note\n\nCosine similarity chunk content.',
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  expect(response.status).toBe(200)
  expect(fetchSpy).toHaveBeenCalled()

  const wsFiles = await remote.workspaceFiles('a', 0, 25, AbortSignal.timeout(10000))
  expect(wsFiles.items).toHaveLength(1)
  expect(wsFiles.items[0]?.embeddingModelKey).toContain('text-embedding-v4')

  const binding = await remote.workspaceLibraries('a', AbortSignal.timeout(10000))
  const libId = binding.defaultLibraryId
  expect(libId).toBeTruthy()
  if (libId !== null) {
    const libFiles = await remote.libraryFiles(libId, 0, 25, AbortSignal.timeout(10000))
    expect(libFiles.items[0]?.embeddingModelKey).toContain('text-embedding-v4')
  }
})

it('shares workspace A indexed PDF immediately with workspace B without setWorkspaceLibraries or re-indexing', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-global-share-')))
  const homeDir = join(base, 'home')
  const wsA = join(base, 'a')
  const wsB = join(base, 'b')
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsA), mkdir(wsB)])

  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', homeDir)

  const workspaces: Workspace[] = [
    {
      id: WorkspaceId('a'),
      path: wsA,
      title: 'Alpha',
      createdAt: '',
      updatedAt: '',
      sessionIds: [SessionId('first')],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    },
    {
      id: WorkspaceId('b'),
      path: wsB,
      title: 'Beta',
      createdAt: '',
      updatedAt: '',
      sessionIds: [SessionId('second')],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    },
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

  await loop.create(SessionId('first'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
  const agentB = await loop.create(SessionId('second'), { provider: 'mock', model: 'mock' }, { cwd: wsB })
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi

  const sharedPdf = buildTestPdf(['Shared Handbook', 'Cross-workspace token SAPPHIRE-777.'])
  const sharedSha = sha256(sharedPdf)
  const uploadQuery = new URLSearchParams({ workspaceId: 'a', name: 'shared-handbook.pdf' })
  const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery.toString()}`, {
    method: 'POST',
    body: Uint8Array.from(sharedPdf).buffer,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  const uploadJson = await uploadResp.json() as {
    ok: boolean
    value?: { file: { status: string; sha256: string; revisionId: string; libraryId?: string } }
  }
  expect(uploadJson).toMatchObject({
    ok: true,
    value: { file: { status: 'indexed', sha256: sharedSha } },
  })
  const libraryId = uploadJson.value?.file.libraryId
  const revisionId = uploadJson.value?.file.revisionId
  expect(libraryId).toBeTruthy()
  expect(revisionId).toBeTruthy()
  if (!libraryId || !revisionId) throw new Error('expected libraryId and revisionId from upload')

  const libsAfterUpload = await remote.listLibraries(AbortSignal.timeout(10000))
  expect(libsAfterUpload).toHaveLength(1)
  const sqliteFile = join(homeDir, 'avenlo', 'raglite', legacyWorkspaceStorageDir('a', wsA), 'raglite-sqlite-v1.sqlite')
  const sqliteStatBefore = await stat(sqliteFile)

  // Open workspace B without ever calling setWorkspaceLibraries('b', ...).
  const statusFromB = await executeKbTool(ctx, agentB, 'avenlo_kb_status', {})
  const statusText = (statusFromB.content[0] as { type: string; text: string }).text
  const parsedStatus = JSON.parse(statusText) as {
    raglite: boolean
    indexedFileCount: number
    attachedLibraryIds: string[]
    libraries: { id: string; indexedFileCount: number }[]
  }
  expect(parsedStatus.raglite).toBe(true)
  expect(parsedStatus.indexedFileCount).toBe(1)
  expect(parsedStatus.attachedLibraryIds).toEqual([libraryId])
  expect(parsedStatus.libraries).toEqual([expect.objectContaining({ id: libraryId, indexedFileCount: 1 })])

  const searchFromB = await executeKbTool(ctx, agentB, 'avenlo_kb_search', { query: 'SAPPHIRE-777' })
  expect(JSON.stringify(searchFromB.content)).toContain('SAPPHIRE-777')
  expect(JSON.stringify(searchFromB.content)).toContain(libraryId)
  expect(searchFromB.meta).toMatchObject({
    avenloKnowledgeCitations: [{
      workspaceId: 'b',
      libraryId,
      path: '.avenlo/knowledge/shared-handbook.pdf',
      sha256: sharedSha,
      revisionId,
      page: 2,
      format: 'pdf',
    }],
  })

  // Zero duplicate empty libraries created and zero re-indexing performed.
  const libsAfterB = await remote.listLibraries(AbortSignal.timeout(10000))
  expect(libsAfterB).toHaveLength(1)
  const sqliteStatAfter = await stat(sqliteFile)
  expect(sqliteStatAfter.ino).toBe(sqliteStatBefore.ino)

  // Original PDF access succeeds from workspace B before explicit detachment.
  const openQuery = new URLSearchParams({
    workspaceId: 'b',
    libraryId,
    path: '.avenlo/knowledge/shared-handbook.pdf',
    sha256: sharedSha,
    revisionId,
    sessionId: 'second',
  })
  const opened = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${openQuery.toString()}`), owner)
  expect(opened.status).toBe(200)
  expect(new Uint8Array(await opened.arrayBuffer())).toEqual(Uint8Array.from(sharedPdf))

  // Explicit setWorkspaceLibraries('b', [], null) immediately revokes original access and search visibility.
  const customB = await remote.setWorkspaceLibraries('b', [], null, AbortSignal.timeout(10000))
  expect(customB.attachedLibraryIds).toEqual([])
  const revoked = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${openQuery.toString()}`), owner)
  expect([403, 404]).toContain(revoked.status)
  const statusAfterRevoke = await executeKbTool(ctx, agentB, 'avenlo_kb_status', {})
  const parsedAfterRevoke = JSON.parse((statusAfterRevoke.content[0] as { type: string; text: string }).text) as {
    indexedFileCount: number
    attachedLibraryIds: string[]
  }
  expect(parsedAfterRevoke.indexedFileCount).toBe(0)
  expect(parsedAfterRevoke.attachedLibraryIds).toEqual([])
})

it('re-checks session workspace library attachment after reading original bytes on libraryId-only original requests', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-toctou-')))
  const homeDir = join(base, 'home')
  const wsA = join(base, 'ws-a')
  const wsB = join(base, 'ws-b')
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(wsA, { recursive: true }),
    mkdir(wsB, { recursive: true }),
  ])

  vi.stubEnv('DSH_HOME', homeDir)

  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })

  const s1 = SessionId('toctou-s1')
  const workspacesA: Workspace[] = [
    {
      id: WorkspaceId('ws-a'),
      path: wsA,
      title: 'WS A',
      createdAt: '',
      updatedAt: '',
      sessionIds: [s1],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    },
    {
      id: WorkspaceId('ws-b'),
      path: wsB,
      title: 'WS B',
      createdAt: '',
      updatedAt: '',
      sessionIds: [],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    },
  ]

  let sessionReassigned = false
  const reassignedWorkspaces: Workspace[] = [
    { ...workspacesA[0]!, sessionIds: [] },
    { ...workspacesA[1]!, sessionIds: [s1] },
  ]
  ctx.provide('workspaceRegistry', {
    list: () => (sessionReassigned ? reassignedWorkspaces : workspacesA),
    get(id: WorkspaceId) {
      return this.list().find(item => item.id === id)
    },
  } as Context['workspaceRegistry'])

  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

  await loop.create(s1, { provider: 'mock', model: 'mock' }, { cwd: wsA })

  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const pdf = buildTestPdf(['TOCTOU Check', 'Confidential body content.'])
  const sha = sha256(pdf)
  const uploadQuery = new URLSearchParams({ workspaceId: 'ws-a', name: 'toctou.pdf' })
  const uploadResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery.toString()}`, {
    method: 'POST',
    body: Uint8Array.from(pdf).buffer,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  const uploadJson = await uploadResp.json() as {
    ok: boolean
    value?: { file: { revisionId: string; libraryId?: string } }
  }
  expect(uploadJson.ok).toBe(true)
  const libraryId = uploadJson.value?.file.libraryId
  const revisionId = uploadJson.value?.file.revisionId
  if (!libraryId || !revisionId) throw new Error('expected libraryId and revisionId')

  const origQuery = new URLSearchParams({
    libraryId,
    path: '.avenlo/knowledge/toctou.pdf',
    sha256: sha,
    revisionId,
    sessionId: s1,
  })
  const okResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${origQuery.toString()}`), owner)
  expect(okResp.status).toBe(200)

  // Bind ws-b explicitly to a separate library so libraryId is never auto-attached to ws-b.
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
  const otherLib = await remote.createLibrary('Unrelated WS-B Library', AbortSignal.timeout(10000))
  await remote.setWorkspaceLibraries('ws-b', [otherLib.id], otherLib.id, AbortSignal.timeout(10000))

  // Simulate session moving from ws-a (attached to libraryId) to ws-b (unattached) mid-read:
  const reg = ctx.get('workspaceRegistry')!
  let checks = 0
  vi.spyOn(reg, 'list').mockImplementation(() => {
    checks += 1
    sessionReassigned = checks >= 3
    return sessionReassigned
      ? [{ ...workspacesA[0]!, sessionIds: [] }, { ...workspacesA[1]!, sessionIds: [s1] }]
      : workspacesA
  })
  const toctouResp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/original?${origQuery.toString()}`), owner)
  expect(toctouResp.status).toBe(403)
})
