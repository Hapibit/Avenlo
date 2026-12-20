import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/raglite.ts'
import type { WorkspaceKnowledgeAccess } from '../src/access.ts'
import { readSourcePassageFromStore } from '../src/raglite/citation-grounding.ts'
import { UnavailableOriginalError } from '../src/raglite/originals.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'

it('reads indexed workspace knowledge sources via readSourceForSession with direct read and search fallback', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-read-source-')))
  const homeDir = join(base, 'home')
  const wsDir = join(base, 'ws')
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(wsDir, { recursive: true })])

  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    closeRagliteDatabases()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', homeDir)

  const sessionId = SessionId('kb-read-source-session')
  const workspace: Workspace = {
    id: WorkspaceId('ws-kb'),
    path: wsDir,
    title: 'Notes',
    createdAt: '',
    updatedAt: '',
    sessionIds: [sessionId],
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }
  ctx.provide('workspaceRegistry', {
    list: () => [workspace],
    get: (id: WorkspaceId) => (id === workspace.id ? workspace : undefined),
  } as Context['workspaceRegistry'])

  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()
  await loop.create(sessionId, { provider: 'mock', model: 'mock' }, { cwd: wsDir })

  // Import a markdown document through the workspace HTTP upload or store
  const ownerCtx = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] })
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const uploadQuery = new URLSearchParams({ workspaceId: 'ws-kb', name: 'dynamic-programming.md' })
  const mdBody = '# Dynamic Programming\n\nBellman optimality principle states that optimal solutions consist of optimal subsolutions.\n'
  const uploadRes = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${uploadQuery.toString()}`, {
    method: 'POST',
    body: mdBody,
    headers: { 'content-type': 'application/octet-stream' },
  }), owner)
  expect(uploadRes.status).toBe(200)

  const remote = ownerCtx.avenloKnowledgeUi
  const direct = await remote.readSourceForSession(
    sessionId,
    { path: '.avenlo/knowledge/dynamic-programming.md', maxChars: 500 },
    AbortSignal.timeout(10_000),
  )
  expect(direct).toMatchObject({
    found: true,
    path: '.avenlo/knowledge/dynamic-programming.md',
  })
  expect(direct.content).toContain('Bellman optimality principle')

  const fallback = await remote.readSourceForSession(
    sessionId,
    { path: 'dynamic-programming.md', label: 'Bellman optimality', maxChars: 500 },
    AbortSignal.timeout(10_000),
  )
  expect(fallback.found).toBe(true)
  expect(fallback.content).toContain('Bellman optimality')

  const missing = await remote.readSourceForSession(
    sessionId,
    { path: 'nonexistent-xyz-999.md', maxChars: 200 },
    AbortSignal.timeout(10_000),
  )
  expect(missing).toEqual({ found: false, reason: 'not-found' })
})

function makePassageStore(overrides: Partial<WorkspaceKnowledgeAccess>): WorkspaceKnowledgeAccess {
  return {
    status: async () => ({
      workspaceRoot: '', workspaceHash: 'h', indexedFileCount: 0, ocrRequiredFiles: [],
      errorFiles: [], skippedLargeFiles: 0, totalChunks: 0, lastSyncedAt: null,
    }),
    watchStatus: async function* () {},
    sync: async () => ({
      workspaceRoot: '', workspaceHash: 'h', added: [], updated: [], removed: [], unchangedCount: 0,
      ocrRequired: [], errors: [], skippedLargeFiles: 0, indexedFileCount: 0, totalChunks: 0,
      syncedAt: '2026-01-01T00:00:00.000Z',
    }),
    files: async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] }),
    search: async () => ({ workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] }),
    importOriginal: async () => ({ path: '', size: 0, file: null }),
    ...overrides,
  }
}

it('rejects stale direct reads, empty content, sibling prefixes, wrong pages, and unrelated fallback hits in readSourcePassageFromStore', async () => {
  const signal = new AbortController().signal
  const onErr = vi.fn()

  const staleEmptyStore = makePassageStore({
    read: async () => ({
      path: 'doc-a.md', format: 'text', currentSha256: 'b'.repeat(64), stale: true, content: '',
    }),
  })
  expect(await readSourcePassageFromStore(staleEmptyStore, { path: 'doc-a.md', label: 'missing' }, signal, onErr))
    .toEqual({ found: false, path: 'doc-a.md', reason: 'stale' })

  const staleNonEmptyStore = makePassageStore({
    read: async () => ({
      path: 'doc-a.md', format: 'text', currentSha256: 'b'.repeat(64), stale: true, content: 'obsolete clause',
    }),
  })
  expect(await readSourcePassageFromStore(staleNonEmptyStore, { path: 'doc-a.md', label: 'clause' }, signal, onErr))
    .toEqual({ found: false, path: 'doc-a.md', reason: 'stale' })

  const unrelatedFallbackStore = makePassageStore({
    read: async () => { throw new Error('ENOENT') },
    search: async (_query, options) => (
      options?.pathPrefix !== undefined
        ? { workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] }
        : {
          workspaceRoot: '',
          autoSynced: false,
          totalHits: 1,
          hits: [{ path: 'unrelated-other.md', format: 'text', snippet: 'wrong content', score: 0.9 }],
        }
    ),
  })
  expect(await readSourcePassageFromStore(unrelatedFallbackStore, { path: 'doc-a.md', label: 'clause 5' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })

  const siblingPrefixStore = makePassageStore({
    read: async () => ({
      path: 'doc-a.md', format: 'text', currentSha256: 'a'.repeat(64), stale: false, content: '   ',
    }),
    search: async () => ({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 1,
      hits: [{ path: 'doc-a.md.bak', format: 'text', snippet: 'backup content', score: 0.8 }],
    }),
  })
  expect(await readSourcePassageFromStore(siblingPrefixStore, { path: 'doc-a.md', label: 'clause 5' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })

  const wrongPageStore = makePassageStore({
    read: async () => { throw new Error('ENOENT') },
    search: async () => ({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 1,
      hits: [{ path: '.avenlo/knowledge/doc-a.md', format: 'pdf', page: 2, snippet: 'page 2 text', score: 0.9 }],
    }),
  })
  expect(await readSourcePassageFromStore(wrongPageStore, { path: 'doc-a.md', page: 5, label: 'clause' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })
})

it('enforces exact slash paths, unique bare-filename suffixes, and libraryId forwarding on fallback search', async () => {
  const signal = new AbortController().signal
  const onErr = vi.fn()

  const searchCalls: Array<{ readonly libraryId?: string | undefined; readonly pathPrefix?: string | undefined }> = []
  const missingSlashPathStore = makePassageStore({
    read: async (_path, slice) => {
      expect(slice?.libraryId).toBe('lib-42')
      throw new UnavailableOriginalError()
    },
    search: async (_query, options) => {
      searchCalls.push({ libraryId: options?.libraryId, pathPrefix: options?.pathPrefix })
      return options?.pathPrefix !== undefined
        ? { workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] }
        : {
          workspaceRoot: '',
          autoSynced: false,
          totalHits: 1,
          hits: [{ path: 'archive/2021/docs/policy.pdf', format: 'pdf', snippet: 'old policy', score: 0.9 }],
        }
    },
  })
  expect(
    await readSourcePassageFromStore(
      missingSlashPathStore,
      { path: 'docs/policy.pdf', libraryId: 'lib-42', label: 'policy' },
      signal,
      onErr,
    ),
  ).toEqual({ found: false, reason: 'not-found' })
  expect(searchCalls).toEqual([
    { libraryId: 'lib-42', pathPrefix: 'docs/policy.pdf' },
    { libraryId: 'lib-42', pathPrefix: undefined },
  ])

  // Ambiguous bare filename must fail closed even when only one hit matches the requested page.
  const ambiguousBareStore = makePassageStore({
    read: async () => { throw new UnavailableOriginalError() },
    search: async (_query, options) => (
      options?.pathPrefix !== undefined
        ? { workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] }
        : {
          workspaceRoot: '',
          autoSynced: false,
          totalHits: 2,
          hits: [
            { path: 'a/guide.md', format: 'text', page: 1, snippet: 'guide a', score: 0.9 },
            { path: 'b/guide.md', format: 'text', page: 2, snippet: 'guide b', score: 0.8 },
          ],
        }
    ),
  })
  expect(await readSourcePassageFromStore(ambiguousBareStore, { path: 'guide.md', page: 1, label: 'guide' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })

  // Direct read throwing missing/error or returning empty must require exact match even for bare filenames.
  const failedBareStore = makePassageStore({
    read: async () => { throw new Error('ENOENT') },
    search: async () => ({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 1,
      hits: [{ path: 'other/guide.md', format: 'text', snippet: 'wrong guide', score: 0.9 }],
    }),
  })
  expect(await readSourcePassageFromStore(failedBareStore, { path: 'guide.md', label: 'guide' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })

  const emptyBareStore = makePassageStore({
    read: async () => ({
      path: 'guide.md', format: 'text', currentSha256: 'a'.repeat(64), stale: false, content: '   ',
    }),
    search: async () => ({
      workspaceRoot: '',
      autoSynced: false,
      totalHits: 1,
      hits: [{ path: 'other/guide.md', format: 'text', snippet: 'wrong guide', score: 0.9 }],
    }),
  })
  expect(await readSourcePassageFromStore(emptyBareStore, { path: 'guide.md', label: 'guide' }, signal, onErr))
    .toEqual({ found: false, reason: 'not-found' })

  // Multiple chunks from the SAME unique file remain unambiguous.
  const uniqueMultiChunkStore = makePassageStore({
    read: async () => { throw new UnavailableOriginalError() },
    search: async (_query, options) => (
      options?.pathPrefix !== undefined
        ? { workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] }
        : {
          workspaceRoot: '',
          autoSynced: false,
          totalHits: 2,
          hits: [
            { path: '.avenlo/knowledge/guide.md', format: 'pdf', page: 1, snippet: 'page 1 text', score: 0.9 },
            { path: '.avenlo/knowledge/guide.md', format: 'pdf', page: 2, snippet: 'page 2 text', score: 0.8 },
          ],
        }
    ),
  })
  expect(await readSourcePassageFromStore(uniqueMultiChunkStore, { path: 'guide.md', page: 2, label: 'guide' }, signal, onErr))
    .toEqual({ found: true, path: '.avenlo/knowledge/guide.md', page: 2, content: 'page 2 text' })
})
