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
import { expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/raglite.ts'
import { buildTestPdf } from './fixtures.ts'

const filename = 'guide.pdf'
const path = '.avenlo/knowledge/' + filename
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

it(
  'keeps verified page links on the original Session across replacement and refuses revoked or foreign originals', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-plugin-')))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', join(base, 'home'))
    const memberships = new Map([['a', ['first']], ['b', ['second']]])
    await Promise.all([...memberships.keys()].map(id => mkdir(join(base, id))))
    const workspaces = (): Workspace[] => [...memberships].map(([id, sessions]) => ({
      id: WorkspaceId(id), path: join(base, id), title: id, createdAt: '', updatedAt: '', sessionIds: sessions.map(id => SessionId(id)),
      async setTitle() {}, async attachSession() {}, async insertSessionBefore() {}, async detachSession() {},
      async status() { return 'ok' },
    }))
    ctx.provide('workspaceRegistry', {
      list: workspaces, get: (id: WorkspaceId) => workspaces().find(ws => ws.id === id),
    } as Context['workspaceRegistry'])
    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()
    const a = await loop.create(SessionId('first'), { provider: 'mock', model: 'mock' }, { cwd: join(base, 'a') })
    const b = await loop.create(SessionId('second'), { provider: 'mock', model: 'mock' }, { cwd: join(base, 'b') })
    const shared = ctx.connection.createSharedFetchHandler('/api')
    const owner = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const guest = ctx.connection.createPeer({ principal: { kind: 'test-knowledge-guest' } })
    const remote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
    const upload = async (workspaceId: string, bytes: Uint8Array, previous?: { sha256: string; revisionId: string }) => {
      const query = new URLSearchParams({ workspaceId, name: filename })
      if (previous) {
        query.set('expectedSha256', previous.sha256)
        query.set('expectedRevisionId', previous.revisionId)
      }
      const response = await shared.fetch(new Request('http://host/api/avenlo/knowledge/upload?' + query.toString(), {
        method: 'POST', body: Uint8Array.from(bytes).buffer, headers: { 'content-type': 'application/octet-stream' },
      }), owner)
      return response.json() as Promise<{ ok: boolean; value?: { file: { libraryId?: string; sha256: string; revisionId: string } } }>
    }
    const open = async (workspaceId: string, revision: { sha256: string; revisionId: string }, sessionId: string, peer = owner) => {
      const query = new URLSearchParams({ workspaceId, path, ...revision, sessionId })
      return shared.fetch(new Request('http://host/api/avenlo/knowledge/original?' + query.toString()), peer)
    }
    const tool = (agent: Agent, name: string, args: Record<string, unknown>) => ctx.tools.execute({
      name, arguments: args, agent, signal: AbortSignal.timeout(30000), callId: ToolCallId(name),
    })
    const first = buildTestPdf(['Overview', 'Lodging allowance is 460.'])
    const updated = buildTestPdf(['Overview', 'Lodging allowance is 620.'])
    const other = buildTestPdf(['Overview', 'Lodging allowance is 375.'])
    const oldSha = digest(first)
    const newSha = digest(updated)
    const receipt = await upload('a', first)
    expect(receipt).toMatchObject({ ok: true, value: { file: { status: 'indexed', sha256: oldSha } } })
    if (!receipt.value) throw new Error('missing initial upload receipt')
    const oldRevision = { sha256: oldSha, revisionId: receipt.value.file.revisionId }
    const libA = receipt.value.file.libraryId
    if (!libA) throw new Error('missing libraryId on initial upload receipt')
    await remote.setWorkspaceLibraries('a', [libA], libA, AbortSignal.timeout(10000))
    // Isolate workspace b explicitly via custom library binding to verify per-workspace upload & cross-workspace original denial.
    const libB = await remote.createLibrary('Workspace B', AbortSignal.timeout(10000))
    await remote.setWorkspaceLibraries('b', [libB.id], libB.id, AbortSignal.timeout(10000))
    await expect(upload('b', other)).resolves.toMatchObject({ ok: true, value: { file: { status: 'indexed' } } })
    const citation = { workspaceId: 'a', path, sha256: newSha, page: 2, format: 'pdf' }
    const search = () => tool(a, 'avenlo_kb_search', { query: 'Lodging allowance' })
    expect((await search()).meta).toMatchObject({ avenloKnowledgeCitations: [{ ...citation, sha256: oldSha }] })
    await expect(upload('a', updated)).resolves.toMatchObject({ ok: false, error: { code: 'knowledge/name-conflict' } })
    const replacement = await upload('a', updated, oldRevision)
    expect(replacement).toMatchObject({ ok: true, value: { file: { sha256: newSha } } })
    if (!replacement.value) throw new Error('missing replacement upload receipt')
    const currentRevision = { sha256: newSha, revisionId: replacement.value.file.revisionId }
    await expect(upload('a', first, oldRevision)).resolves.toMatchObject({ ok: false, error: { code: 'knowledge/version-conflict' } })
    const found = await search()
    expect(found.meta).toMatchObject({ avenloKnowledgeCitations: [citation] })
    const hitText = found.content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .flatMap((block) => {
        const parsed = JSON.parse(block.text) as { hits?: Array<{ snippet?: string; content?: string }> }
        return (parsed.hits ?? []).map(hit => `${hit.snippet ?? ''} ${hit.content ?? ''}`)
      })
      .join('\n')
    expect(hitText).toContain('620')
    expect(hitText).not.toContain('460')
    const read = await tool(a, 'avenlo_kb_read', { path, expected_sha256: newSha, page: 2 })
    expect(read.meta).toMatchObject({ avenloKnowledgeCitations: [citation] })
    await expect(remote.searchWorkspaceIndex('a', 'Lodging allowance', undefined, AbortSignal.timeout(20000)))
      .resolves.toMatchObject({ avenloKnowledgeCitations: [citation] })
    const currentOriginal = await open('a', currentRevision, 'first')
    expect(currentOriginal.headers.get('content-type')).toBe('application/pdf')
    expect(currentOriginal.headers.get('cache-control')).toContain('no-store')
    expect(new Uint8Array(await currentOriginal.arrayBuffer())).toEqual(Uint8Array.from(updated))
    expect(new Uint8Array(await (await open('a', oldRevision, 'first')).arrayBuffer())).toEqual(Uint8Array.from(first))
    expect((await open('a', currentRevision, 'second')).ok).toBe(false)
    expect((await open('b', currentRevision, 'second')).ok).toBe(false)
    expect((await open('a', currentRevision, 'first', guest)).status).toBe(403)
    await expect(remote.removeWorkspaceOriginal('a', path, oldSha, oldRevision.revisionId, AbortSignal.timeout(20000)))
      .rejects.toMatchObject({ isDSHRemoteError: true, code: 'knowledge/version-conflict' })
    await remote.removeWorkspaceOriginal('a', path, newSha, currentRevision.revisionId, AbortSignal.timeout(20000))
    expect((await open('a', oldRevision, 'first')).ok).toBe(false)
    expect((await open('a', currentRevision, 'first')).ok).toBe(false)
    expect((await search()).meta).not.toMatchObject({ avenloKnowledgeCitations: [citation] })
    expect(JSON.stringify((await tool(b, 'avenlo_kb_search', { query: 'Lodging allowance' })).content)).toContain('375')
    const reimported = await upload('a', updated)
    expect(reimported.value?.file.revisionId).not.toBe(currentRevision.revisionId)
    expect((await open('a', currentRevision, 'first')).ok).toBe(false)
  }, 90000)
