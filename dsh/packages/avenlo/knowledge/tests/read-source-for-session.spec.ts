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
