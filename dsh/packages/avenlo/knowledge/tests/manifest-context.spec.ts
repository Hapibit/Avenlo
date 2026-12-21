import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from '../src/access.ts'
import { formatWorkspaceKnowledgeManifest, registerWorkspaceKnowledge } from '../src/mount.ts'
import * as plugin from '../src/raglite.ts'
import type { KnowledgeFileDetail } from '../src/types.ts'
import { buildTestPdf } from './fixtures.ts'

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

  const workspaces = (): Workspace[] => [{
    id: WorkspaceId('ws-a'),
    path: wsDir,
    title: 'ws-a',
    createdAt: '',
    updatedAt: '',
    sessionIds: [SessionId('root-session')],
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
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()

  const rootAgent = await loop.create(SessionId('root-session'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
  const childHandle = await ctx.agents.create({
    sessionId: SessionId('child-session'),
    parentAgent: rootAgent,
    agentOptions: { provider: 'mock', model: 'mock' },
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

  const workspaces = (): Workspace[] => [{
    id: WorkspaceId('ws-err'),
    path: wsDir,
    title: 'ws-err',
    createdAt: '',
    updatedAt: '',
    sessionIds: [SessionId('err-session')],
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
