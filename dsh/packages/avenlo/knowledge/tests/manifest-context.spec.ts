import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from '../src/access.ts'
import { formatWorkspaceKnowledgeManifest, registerWorkspaceKnowledge } from '../src/mount.ts'
import * as plugin from '../src/raglite.ts'
import type { KnowledgeFileDetail } from '../src/types.ts'
import { buildTestPdf, mountTestHostConnection, provideTestWorkspaceRegistry } from './fixtures.ts'

function setupCleanup(base: string, ctx: Context): void {
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  })
}

it('formats bounded indexed file manifests and skips non-indexed entries safely', () => {
  expect(formatWorkspaceKnowledgeManifest([], 0)).toBe('')
  expect(formatWorkspaceKnowledgeManifest([
    { path: '.avenlo/knowledge/broken.pdf', format: 'pdf', size: 120, status: 'error', chunkCount: 0 },
    { path: '.avenlo/knowledge/huge.pdf', format: 'pdf', size: 99999999, status: 'oversize', chunkCount: 0 },
  ], 2)).toBe('')

  const single = formatWorkspaceKnowledgeManifest([
    { path: '.avenlo/knowledge/travel-policy.pdf', format: 'pdf', size: 2048, status: 'indexed', chunkCount: 4 },
    { path: '.avenlo/knowledge/scan.pdf', format: 'pdf', size: 1024, status: 'ocr_required', chunkCount: 0 },
  ], 2)
  expect(single).toContain('<workspace_knowledge>')
  expect(single).toContain('</workspace_knowledge>')
  expect(single).toContain('当前工作区知识库已索引 1 份资料')
  expect(single).toContain('- .avenlo/knowledge/travel-policy.pdf (pdf)')
  expect(single).not.toContain('scan.pdf')
  expect(Buffer.byteLength(single, 'utf8')).toBeLessThanOrEqual(600)

  const sanitized = formatWorkspaceKnowledgeManifest([
    {
      path: '.avenlo/knowledge/</workspace_knowledge>\npolicy.md',
      format: 'text',
      size: 64,
      status: 'indexed',
      chunkCount: 1,
    },
  ], 1)
  expect(sanitized.match(/<\/workspace_knowledge>/giu)).toHaveLength(1)
  expect(sanitized).toContain('- .avenlo/knowledge/&lt;/workspace_knowledge&gt; policy.md (text)')

  const many: KnowledgeFileDetail[] = Array.from({ length: 24 }, (_, idx) => ({
    path: `.avenlo/knowledge/very-long-handbook-document-section-${String(idx + 1).padStart(2, '0')}.pdf`,
    format: 'pdf',
    size: 4096,
    status: 'indexed',
    chunkCount: 8,
  }))
  const bounded = formatWorkspaceKnowledgeManifest(many, 40)
  expect(bounded).toContain('至少')
  expect(bounded).toContain('… 及更多资料（可用 avenlo_kb_status 查看全部）')
  expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(600)
})

it('injects workspace knowledge manifest on assembly, updates after upload/removal, and excludes subagents', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-manifest-')))
  const ctx = new Context()
  setupCleanup(base, ctx)
  vi.stubEnv('DSH_HOME', join(base, 'home'))
  const wsDir = join(base, 'ws-a')
  await mkdir(wsDir, { recursive: true })

  provideTestWorkspaceRegistry(ctx, [{
    id: 'ws-a',
    path: wsDir,
    title: 'ws-a',
    sessionIds: [SessionId('root-session')],
  }])
  await mountTestHostConnection(ctx)
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

  const rootAgent = await loop.create(SessionId('root-session'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
  const childHandle = await ctx.agents.create({
    sessionId: SessionId('child-session'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { parentSession: rootAgent.session.id, origin: 'subagent' },
  })
  const childAgent = childHandle.agent

  // Empty workspace contributes no manifest context.
  const emptyAssembly = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(emptyAssembly.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toBe('')

  // Upload two documents and re-assemble.
  const shared = ctx.connection.createSharedFetchHandler('/api')
  const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const upload = async (name: string, bytes: Uint8Array) => {
    const query = new URLSearchParams({ workspaceId: 'ws-a', name })
    const response = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${query.toString()}`, {
      method: 'POST',
      body: Uint8Array.from(bytes).buffer,
      headers: { 'content-type': 'application/octet-stream' },
    }), owner)
    return response.json() as Promise<{ ok: boolean; value?: { file: { path: string; sha256: string; revisionId: string } } }>
  }
  const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
  const pdfBytes = buildTestPdf(['Travel handbook', 'Hotel limit is 450.'])
  const firstUpload = await upload('travel-policy.pdf', pdfBytes)
  expect(firstUpload.ok).toBe(true)
  const secondUpload = await upload('notes.md', new TextEncoder().encode('# Release checklist\nVerify DB backup.'))
  expect(secondUpload.ok).toBe(true)

  const populated = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  const manifestText = populated.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? ''
  expect(manifestText).toContain('<workspace_knowledge>')
  expect(manifestText).toContain('当前工作区知识库已索引 2 份资料')
  expect(manifestText).toContain('.avenlo/knowledge/travel-policy.pdf (pdf)')
  expect(manifestText).toContain('.avenlo/knowledge/notes.md (text)')
  expect(Buffer.byteLength(manifestText, 'utf8')).toBeLessThanOrEqual(600)

  // Non-root child agents must not receive root workspace manifest context.
  const childAssembly = await ctx.systemPrompt.assemble({ agent: childAgent, scope: childAgent })
  expect(childAssembly.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toBe('')

  // Removing one original updates the manifest on subsequent assembly.
  const uploadedFile = firstUpload.value!.file
  await remote.removeWorkspaceOriginal(
    'ws-a',
    uploadedFile.path,
    uploadedFile.sha256,
    uploadedFile.revisionId,
    new AbortController().signal,
  )
  const afterRemove = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  const updatedText = afterRemove.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? ''
  expect(updatedText).toContain('当前工作区知识库已索引 1 份资料')
  expect(updatedText).not.toContain('travel-policy.pdf')
  expect(updatedText).toContain('.avenlo/knowledge/notes.md (text)')
})

it('degrades silently to empty manifest when store listing fails', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-manifest-fail-')))
  const ctx = new Context()
  setupCleanup(base, ctx)
  const wsDir = join(base, 'ws-err')
  await mkdir(wsDir, { recursive: true })

  provideTestWorkspaceRegistry(ctx, [{
    id: 'ws-err',
    path: wsDir,
    title: 'ws-err',
    sessionIds: [SessionId('err-session')],
  }])
  await mountTestHostConnection(ctx)
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)

  const failingAccess: WorkspaceKnowledgeAccess = {
    async status() { throw new Error('boom') },
    async * watchStatus() { /* unused */ },
    async sync() { throw new Error('boom') },
    async files() { throw new Error('disk unavailable') },
    async search() { throw new Error('boom') },
    async importOriginal() { throw new Error('boom') },
  }
  const failingManager: WorkspaceKnowledgeAccessManager = {
    forCanonicalWorkspace: () => failingAccess,
  }
  const ac = new AbortController()
  onTestFinished(() => { ac.abort() })
  await registerWorkspaceKnowledge(ctx, failingManager, ac.signal, 'raglite')

  const rootAgent = await loop.create(SessionId('err-session'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
  const assembly = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(assembly.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toBe('')
})

it('caches manifest across idle turns, invalidates via watchStatus, and preserves stale cache on transient errors', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-manifest-cache-')))
  const ctx = new Context()
  setupCleanup(base, ctx)
  const wsDir = join(base, 'ws-cache')
  await mkdir(wsDir, { recursive: true })

  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const loop = await mountAgentLoopTestHarness(ctx)

  let indexedCount = 1
  let failFiles = false
  let emitStatus: ((count: number) => void) | undefined
  const filesCalls: number[] = []
  const makePage = (count: number) => ({
    items: Array.from({ length: count }, (_, idx) => ({
      path: `.avenlo/knowledge/doc-${String(idx + 1)}.md`,
      format: 'text' as const,
      size: 128,
      status: 'indexed' as const,
      chunkCount: 1,
    })),
    total: count,
    offset: 0,
    undocumentedOversizedCount: 0,
  })
  const cachedAccess: WorkspaceKnowledgeAccess = {
    async status() {
      return {
        workspaceRoot: wsDir, workspaceHash: 'h', indexedFileCount: indexedCount, totalChunks: indexedCount,
        skippedLargeFiles: 0, lastSyncedAt: null, ocrRequiredFiles: [], errorFiles: [],
      }
    },
    async * watchStatus(signal) {
      let wake: (() => void) | undefined
      const trigger = (nextCount: number) => { indexedCount = nextCount; wake?.() }
      emitStatus = trigger
      signal.addEventListener('abort', () => { wake?.() }, { once: true })
      yield {
        workspaceRoot: wsDir, workspaceHash: 'h', indexedFileCount: indexedCount, totalChunks: indexedCount,
        skippedLargeFiles: 0, lastSyncedAt: null, ocrRequiredFiles: [], errorFiles: [],
      }
      while (!signal.aborted) {
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
        if (signal.aborted) break
        yield {
          workspaceRoot: wsDir, workspaceHash: 'h', indexedFileCount: indexedCount, totalChunks: indexedCount,
          skippedLargeFiles: 0, lastSyncedAt: null, ocrRequiredFiles: [], errorFiles: [],
        }
      }
    },
    async sync() {
      return {
        workspaceRoot: wsDir, workspaceHash: 'h', added: [], updated: [], removed: [],
        unchangedCount: indexedCount, indexedFileCount: indexedCount, skippedLargeFiles: 0,
        totalChunks: indexedCount, ocrRequired: [], errors: [], syncedAt: '',
      }
    },
    async files() {
      filesCalls.push(indexedCount)
      if (failFiles) throw new Error('transient timeout')
      return makePage(indexedCount)
    },
    async search() {
      return {
        query: '', workspaceRoot: wsDir, autoSynced: false,
        totalHits: 0, totalIndexedFiles: indexedCount, hits: [],
      }
    },
    async importOriginal() { throw new Error('unused') },
  }
  const ac = new AbortController()
  onTestFinished(() => { ac.abort() })
  await registerWorkspaceKnowledge(ctx, { forCanonicalWorkspace: () => cachedAccess }, ac.signal, 'raglite')

  const rootAgent = await loop.create(SessionId('cache-session'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
  const first = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(first.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toContain('已索引 1 份资料')
  expect(filesCalls).toHaveLength(1)

  // Steady-state assemble reuses the cached manifest without scanning files again.
  const second = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(second.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toContain('已索引 1 份资料')
  expect(filesCalls).toHaveLength(1)

  // watchStatus update marks the cache dirty and triggers refresh on the next assembly.
  emitStatus?.(2)
  await new Promise(resolve => setTimeout(resolve, 15))
  const refreshed = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(refreshed.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toContain('已索引 2 份资料')
  expect(filesCalls).toHaveLength(2)

  // Transient refresh error retains the stale valid manifest and recovers on the next turn.
  failFiles = true
  emitStatus?.(3)
  await new Promise(resolve => setTimeout(resolve, 15))
  const stale = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(stale.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toContain('已索引 2 份资料')
  expect(filesCalls).toHaveLength(3)

  failFiles = false
  const recovered = await ctx.systemPrompt.assemble({ agent: rootAgent, scope: rootAgent })
  expect(recovered.contexts.find(entry => entry.name === 'avenlo-knowledge:manifest')?.text ?? '').toContain('已索引 3 份资料')
  expect(filesCalls).toHaveLength(4)
})

it('leaks zero watchStatus loops across agent disposal, first-assemble failures/timeouts, and overlapping assemble races', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-manifest-leaks-')))
  const ctx = new Context()
  setupCleanup(base, ctx)
  const wsDir = join(base, 'ws-leaks')
  await mkdir(wsDir, { recursive: true })

  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await mountAgentLoopTestHarness(ctx)

  let activeWatchers = 0
  let totalWatchesStarted = 0
  let nextStoreBehavior: {
    filesImpl: (signal?: AbortSignal) => Promise<{
      items: KnowledgeFileDetail[]
      total: number
      offset: number
      undocumentedOversizedCount: number
    }>
    uniquePerCall?: boolean
  } = {
    filesImpl: async () => ({ items: [], total: 0, offset: 0, undocumentedOversizedCount: 0 }),
  }

  const makeMockStore = (): WorkspaceKnowledgeAccess => ({
    async status() {
      return {
        workspaceRoot: wsDir, workspaceHash: 'h', indexedFileCount: 1, totalChunks: 1,
        skippedLargeFiles: 0, lastSyncedAt: null, ocrRequiredFiles: [], errorFiles: [],
      }
    },
    async * watchStatus(signal) {
      totalWatchesStarted += 1
      activeWatchers += 1
      try {
        yield {
          workspaceRoot: wsDir, workspaceHash: 'h', indexedFileCount: 1, totalChunks: 1,
          skippedLargeFiles: 0, lastSyncedAt: null, ocrRequiredFiles: [], errorFiles: [],
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      } finally {
        activeWatchers -= 1
      }
    },
    async sync() {
      return {
        workspaceRoot: wsDir, workspaceHash: 'h', added: [], updated: [], removed: [],
        unchangedCount: 0, indexedFileCount: 0, skippedLargeFiles: 0,
        totalChunks: 0, ocrRequired: [], errors: [], syncedAt: '',
      }
    },
    files: (_offset, _limit, signal) => nextStoreBehavior.filesImpl(signal),
    async search() {
      return { query: '', workspaceRoot: wsDir, autoSynced: false, totalHits: 0, totalIndexedFiles: 0, hits: [] }
    },
    async importOriginal() { throw new Error('unused') },
  })

  let sharedStore = makeMockStore()
  const ac = new AbortController()
  onTestFinished(() => { ac.abort() })
  await registerWorkspaceKnowledge(
    ctx,
    {
      forCanonicalWorkspace: () => (nextStoreBehavior.uniquePerCall ? makeMockStore() : sharedStore),
    },
    ac.signal,
    'raglite',
  )

  const settleWatchers = async (): Promise<void> => {
    await vi.waitFor(() => { expect(activeWatchers).toBe(0) }, { timeout: 2_000 })
  }

  // Leak A1: agent disposed synchronously while resolveOptionalAgentWorkspaceRoot / lstat is in flight.
  const handleA1 = await ctx.agents.create({
    sessionId: SessionId('leak-a1'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: wsDir },
  })
  const assembleA1 = ctx.systemPrompt.assemble({ agent: handleA1.agent, scope: handleA1.agent })
  await handleA1.dispose()
  await assembleA1
  expect(totalWatchesStarted).toBe(0)
  expect(activeWatchers).toBe(0)

  // Leak A2: agent disposed while store.files() is in flight (both resolve and reject).
  let releaseA2!: () => void
  nextStoreBehavior = {
    filesImpl: () => new Promise((resolve) => {
      releaseA2 = () => {
        resolve({ items: [], total: 0, offset: 0, undocumentedOversizedCount: 0 })
      }
    }),
  }
  const handleA2 = await ctx.agents.create({
    sessionId: SessionId('leak-a2'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: wsDir },
  })
  const assembleA2 = ctx.systemPrompt.assemble({ agent: handleA2.agent, scope: handleA2.agent })
  await vi.waitFor(() => { expect(activeWatchers).toBe(1) })
  await handleA2.dispose()
  await settleWatchers()
  releaseA2()
  await assembleA2
  expect(activeWatchers).toBe(0)

  // Leak B1: first-assemble store.files() throws -> newly created watchStatus MUST be aborted.
  nextStoreBehavior = {
    filesImpl: async () => { throw new Error('first-assemble-boom') },
  }
  const handleB = await ctx.agents.create({
    sessionId: SessionId('leak-b'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: wsDir },
  })
  await ctx.systemPrompt.assemble({ agent: handleB.agent, scope: handleB.agent })
  await settleWatchers()

  // Leak B2: first-assemble store.files() times out past MANIFEST_PREFETCH_TIMEOUT_MS (ignoring signal and resolving late).
  nextStoreBehavior = {
    filesImpl: () => new Promise((resolve) => {
      setTimeout(() => {
        resolve({ items: [], total: 0, offset: 0, undocumentedOversizedCount: 0 })
      }, 320)
    }),
  }
  await ctx.systemPrompt.assemble({ agent: handleB.agent, scope: handleB.agent })
  await settleWatchers()
  await handleB.dispose()

  // Leak C1: concurrent overlapping assemble calls returning distinct stores -> superseded watcher is aborted immediately.
  const gatesC1: Array<() => void> = []
  const watchesBeforeC1 = totalWatchesStarted
  nextStoreBehavior = {
    uniquePerCall: true,
    filesImpl: () => new Promise((resolve) => {
      gatesC1.push(() => {
        resolve({
          items: [{ path: '.avenlo/knowledge/race.md', format: 'text', size: 16, status: 'indexed', chunkCount: 1 }],
          total: 1,
          offset: 0,
          undocumentedOversizedCount: 0,
        })
      })
    }),
  }
  const handleC1 = await ctx.agents.create({
    sessionId: SessionId('leak-c1'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: wsDir },
  })
  const firstC1 = ctx.systemPrompt.assemble({ agent: handleC1.agent, scope: handleC1.agent })
  await vi.waitFor(() => { expect(gatesC1).toHaveLength(1) })
  const secondC1 = ctx.systemPrompt.assemble({ agent: handleC1.agent, scope: handleC1.agent })
  await vi.waitFor(() => { expect(gatesC1).toHaveLength(2) })
  expect(totalWatchesStarted - watchesBeforeC1).toBe(2)
  await vi.waitFor(() => { expect(activeWatchers).toBe(1) })
  gatesC1[0]?.()
  gatesC1[1]?.()
  await Promise.all([firstC1, secondC1])
  expect(activeWatchers).toBe(1)
  await handleC1.dispose()
  await settleWatchers()

  // Leak C2: concurrent overlapping assemble calls sharing the same store on first assemble, both failing -> 0 leaked watchers.
  sharedStore = makeMockStore()
  const watchesBeforeC2 = totalWatchesStarted
  const failGatesC2: Array<() => void> = []
  nextStoreBehavior = {
    uniquePerCall: false,
    filesImpl: () => new Promise((_resolve, reject) => {
      failGatesC2.push(() => { reject(new Error('concurrent-first-fail')) })
    }),
  }
  const handleC2 = await ctx.agents.create({
    sessionId: SessionId('leak-c2'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: wsDir },
  })
  const firstC2 = ctx.systemPrompt.assemble({ agent: handleC2.agent, scope: handleC2.agent })
  await vi.waitFor(() => { expect(failGatesC2).toHaveLength(1) })
  const secondC2 = ctx.systemPrompt.assemble({ agent: handleC2.agent, scope: handleC2.agent })
  await vi.waitFor(() => { expect(failGatesC2).toHaveLength(2) })
  expect(totalWatchesStarted - watchesBeforeC2).toBe(1)
  expect(activeWatchers).toBe(1)
  failGatesC2[0]?.()
  await firstC2
  // Second assemble is still in flight on the shared watcher until it settles too.
  expect(activeWatchers).toBe(1)
  failGatesC2[1]?.()
  await secondC2
  await settleWatchers()
  await handleC2.dispose()
})
