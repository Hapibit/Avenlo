import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { executeSingleTool, mountTestHostConnection, provideTestWorkspaceRegistry, type TestWorkspaceEntry } from './fixtures.ts'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { DEFAULT_MAX_FILE_BYTES } from '../src/access.ts'
import * as knowledgePlugin from '../src/index.ts'
import { resolveLocalEmbeddingConfig } from '../src/local-embedding.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { UNAVAILABLE_RAGFLOW_RUNTIME_STATUS } from '../src/remote.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { registerKnowledgeTools } from '../src/tools.ts'
import type { KnowledgeReadResult, KnowledgeSearchHit } from '../src/types.ts'
import { assertRealpathInsideWorkspace, canonicalWorkspaceRoot } from '../src/workspace.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'test-knowledge-guest': { readonly kind: 'test-knowledge-guest' }
  }
}

class MockLlmAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeWorkspaceEntity(id: string, path: string, sessionIds: readonly SessionId[]): TestWorkspaceEntry {
  const now = new Date().toISOString()
  return {
    id,
    path,
    title: id,
    createdAt: now,
    updatedAt: now,
    sessionIds,
  }
}

function unwrapToolJson<T extends object>(result: ToolExecutionResult, requiredField?: keyof T): T {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || !('result' in result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error(`Expected JSON tool result, received: ${JSON.stringify(result)}`)
  }
  const payload: unknown = JSON.parse(result.value.result)
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
    || (requiredField !== undefined && !Object.hasOwn(payload, requiredField))) {
    throw new Error('Expected an object matching the tool response fields')
  }
  return payload as T
}

describe('avenlo workspace knowledge base plugin, tools, remote, and boundaries', () => {
  let suiteRoot: string
  let dshHome: string
  let workspaceA: string
  let workspaceB: string
  const disposers: (() => Promise<void>)[] = []

  beforeEach(async () => {
    suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-suite-')))
    dshHome = join(suiteRoot, 'dsh-home')
    workspaceA = join(suiteRoot, 'workspace-a')
    workspaceB = join(suiteRoot, 'workspace-b')
    await Promise.all([mkdir(dshHome, { recursive: true }), mkdir(workspaceA), mkdir(workspaceB)])
    vi.stubEnv('DSH_HOME', dshHome)
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose()
    }
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.unstubAllEnvs()
    await rm(suiteRoot, { recursive: true, force: true })
  })

  async function bootHost(
    workspaces: readonly TestWorkspaceEntry[] = [makeWorkspaceEntity('ws-a', workspaceA, []), makeWorkspaceEntity('ws-b', workspaceB, [])],
  ) {
    const ctx = new Context()
    await mountTestHostConnection(ctx)
    provideTestWorkspaceRegistry(ctx, workspaces)
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const pluginFiber = await ctx.plugin(knowledgePlugin, { embeddingMode: 'lexical' }).await()
    const shared = ctx.connection.createSharedFetchHandler('/api')
    const ownerPeer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const ownerRemote = ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'],
    }).avenloKnowledgeUi
    disposers.push(async () => {
      await ctx.fiber.dispose()
    })

    const createRootAgent = async (sessionId: string, cwd = workspaceA): Promise<Agent> =>
      loop.create(SessionId(sessionId), { provider: 'mock', model: 'mock' }, { cwd })

    const executeTool = (agent: Agent, name: string, args: Record<string, unknown>) =>
      executeSingleTool(ctx, {
        name,
        callId: ToolCallId(`${name}-${Math.random().toString(16).slice(2, 8)}`),
        arguments: args,
        agent,
        signal: AbortSignal.timeout(20_000),
      })

    const upload = async (workspaceId: string, name: string, content: string | Uint8Array) => {
      const bodyBytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
      const query = new URLSearchParams({ workspaceId, name })
      const resp = await shared.fetch(new Request(`http://host/api/avenlo/knowledge/upload?${query}`, {
        method: 'POST',
        body: Uint8Array.from(bodyBytes).buffer,
        headers: { 'content-type': 'application/octet-stream' },
      }), ownerPeer)
      const json = await resp.json() as {
        ok: boolean
        value?: { path: string; file?: { sha256: string; revisionId: string; libraryId?: string } }
      }
      expect(resp.status, JSON.stringify(json)).toBe(200)
      expect(json.ok).toBe(true)
      return json.value!
    }

    return { ctx, loop, pluginFiber, ownerRemote, createRootAgent, executeTool, upload }
  }

  it('does not import or register pluginState and configures concurrency safety on query tools only', async () => {
    const srcIndexText = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(srcIndexText).not.toContain('pluginState')
    expect(srcIndexText).not.toContain('dsh-plugin-state')
    expect(knowledgePlugin.name).toBe('avenlo-raglite-knowledge')

    const host = await bootHost([makeWorkspaceEntity('ws-plan', workspaceA, [SessionId('sess-plan')])])
    const agent = await host.createRootAgent('sess-plan')
    const statusTool = agent.ctx.tools.get('avenlo_kb_status', agent)
    const searchTool = agent.ctx.tools.get('avenlo_kb_search', agent)
    const readTool = agent.ctx.tools.get('avenlo_kb_read', agent)
    const outlineTool = agent.ctx.tools.get('avenlo_kb_outline', agent)
    const syncTool = agent.ctx.tools.get('avenlo_kb_sync', agent)

    expect(statusTool?.isConcurrencySafe?.({})).toBe(true)
    expect(searchTool?.isConcurrencySafe?.({ query: 'x' })).toBe(true)
    expect(readTool?.isConcurrencySafe?.({ path: 'a.pdf' })).toBe(true)
    expect(outlineTool?.isConcurrencySafe?.({ path: 'a.pdf' })).toBe(true)
    expect(syncTool?.isConcurrencySafe?.({})).toBe(false)
  })

  it('registers full tools on root Agents and read-only tools on child subagents, disposing cleanly on unload', async () => {
    const host = await bootHost()
    const rootHandle = await host.ctx.agents.create({
      sessionId: SessionId('sess-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceA },
    })
    const childHandle = await host.ctx.agents.create({
      sessionId: SessionId('sess-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceA, parentSession: rootHandle.agent.session.id, origin: 'subagent' },
    })

    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_search', rootHandle.agent)).toBeDefined()
    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_sync', rootHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_status', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_search', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_read', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_sync', childHandle.agent)).toBeUndefined()

    const subStatus = await host.executeTool(childHandle.agent, 'avenlo_kb_status', {})
    expect(subStatus.isError).toBe(false)

    await host.pluginFiber.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_search', rootHandle.agent)).toBeUndefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_search', childHandle.agent)).toBeUndefined()
    await childHandle.dispose()
    await rootHandle.dispose()
  })

  it('fails closed without AgentRegistry when executing registered tools', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    disposers.push(async () => { await ctx.fiber.dispose() })
    const agent = await loop.create(SessionId('sess-no-registry'), { provider: 'mock', model: 'mock' }, { cwd: workspaceA })
    const noAgentsCtx = new Proxy(ctx, {
      get(target, prop): unknown {
        if (prop === 'agents') return undefined
        if (prop === 'get') {
          return (serviceName: string): unknown => (serviceName === 'agents' ? undefined : target.get(serviceName))
        }
        return Reflect.get(target, prop, target)
      },
    })
    const detachedAgent = new Proxy(agent, {
      get(target, prop): unknown {
        if (prop === 'ctx') return noAgentsCtx
        return Reflect.get(target, prop, target)
      },
    })
    const disposeDetached = registerKnowledgeTools(
      detachedAgent,
      {
        forCanonicalWorkspace: () => {
          throw new Error('should not access workspace store without AgentRegistry')
        },
      },
      new AbortController().signal,
      'raglite',
    )
    expect(noAgentsCtx.tools.get('avenlo_kb_status', detachedAgent)).toBeDefined()
    const noAgentsResult = await executeSingleTool(ctx, {
      name: 'avenlo_kb_status',
      callId: ToolCallId('call-no-agents'),
      arguments: {},
      agent: detachedAgent,
      signal: AbortSignal.timeout(10_000),
    })
    disposeDetached()
    expect(noAgentsResult.isError).toBe(true)
    expect(JSON.stringify(noAgentsResult)).toContain('运行中 Agent')
  })

  it('exposes owner-only KnowledgeUiRemote RPCs, rejects guests/raw paths, streams updates, and returns unavailable RAGFlow runtime', async () => {
    const host = await bootHost([
      makeWorkspaceEntity('cold-alpha', workspaceA, [SessionId('sess-ui-1')]),
      makeWorkspaceEntity('cold-beta', workspaceB, [SessionId('sess-ui-2')]),
    ])
    const rootAgent = await host.createRootAgent('sess-ui-1', workspaceA)
    await host.createRootAgent('sess-ui-2', workspaceB)
    const guest = host.ctx.extend({
      invocation: { peer: { principal: { kind: 'test-knowledge-guest' } } } as Context['invocation'],
    }).avenloKnowledgeUi
    const owner = host.ownerRemote
    const controller = new AbortController()
    const { signal } = controller

    await expect(guest.workspaceStatus('cold-alpha', signal)).rejects.toThrow(/拥有者/u)
    await expect(guest.status(rootAgent.session.id, signal)).rejects.toThrow(/拥有者/u)
    await expect(guest.searchIndex(rootAgent.session.id, 'needle', undefined, signal)).rejects.toThrow(/拥有者/u)
    await expect(owner.status('non-existent-session', signal)).rejects.toThrow(/存活的根会话/)
    await expect(owner.workspaceStatus(workspaceA, signal)).rejects.toThrow(/工作区/u)
    await expect(owner.syncWorkspace('cold-alpha', [join(workspaceA, 'alpha.md')], signal)).rejects.toThrow(/相对路径/u)
    await expect(owner.syncWorkspace('cold-alpha', ['../beta.md'], signal)).rejects.toThrow(/不存在|相对路径|超出/u)
    await expect(owner.searchIndex(rootAgent.session.id, '  ', undefined, signal)).rejects.toThrow(/检索词/u)

    const libB = await owner.createLibrary('Beta Only', signal)
    await owner.setWorkspaceLibraries('cold-beta', [libB.id], libB.id, signal)

    const stream = owner.watchWorkspaceStatus('cold-alpha', signal)[Symbol.asyncIterator]()
    try {
      await expect(stream.next()).resolves.toMatchObject({ value: { indexedFileCount: 0 } })
      const changed = stream.next()
      await host.upload('cold-alpha', 'alpha.md', 'needle in alpha workspace')
      await expect(changed).resolves.toMatchObject({ value: { indexedFileCount: 1 } })
      await expect(owner.searchWorkspaceIndex('cold-alpha', 'needle', undefined, signal)).resolves.toMatchObject({
        totalHits: 1, hits: [{ path: '.avenlo/knowledge/alpha.md' }],
      })
      await expect(owner.searchWorkspaceIndex('cold-beta', 'needle', undefined, signal)).resolves.toMatchObject({
        totalHits: 0, hits: [],
      })
    } finally {
      controller.abort()
      await stream.return?.()
    }

    const freshSignal = AbortSignal.timeout(10_000)
    await expect(owner.ragflowRuntimeStatus(freshSignal)).resolves.toEqual(UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
    await expect(owner.ragflowRuntimeStart(freshSignal)).resolves.toEqual(UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
    await expect(owner.ragflowRuntimeStop(freshSignal)).resolves.toEqual(UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
  })

  it('bounds model-visible evidence, continues with nextOffsetChars, enforces 32 KiB budget, and withholds stale hits', async () => {
    const host = await bootHost([makeWorkspaceEntity('evidence', workspaceA, [SessionId('sess-evidence')])])
    const agent = await host.createRootAgent('sess-evidence', workspaceA)

    const body = 'prefix ' + '𠮷'.repeat(3500) + ' tail'
    await host.upload('evidence', 'long.md', body)

    const lookup = unwrapToolJson<{ hits: Array<KnowledgeSearchHit & {
      verifiedSource?: KnowledgeReadResult & { nextOffsetChars?: number }
    }> }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'prefix' }))
    const hit = lookup.hits[0]
    expect(hit?.verifiedSource).toMatchObject({
      path: '.avenlo/knowledge/long.md', currentSha256: hit?.sha256, stale: false, startLine: 1, endLine: 1,
    })
    const verified = hit?.verifiedSource
    if (verified === undefined) throw new Error('Missing verified source')
    expect(verified.content.length).toBeGreaterThan(hit?.snippet.length ?? 0)
    expect(verified.content).toBe(body.slice(0, verified.nextOffsetChars))
    expect(verified.content).toBe(verified.content.toWellFormed())
    expect(Buffer.byteLength(JSON.stringify(lookup), 'utf8')).toBeLessThanOrEqual(32 * 1024)

    const first = unwrapToolJson<{ content: string; nextOffsetChars: number; currentSha256: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: '.avenlo/knowledge/long.md' }),
    )
    expect(first.content.length).toBeLessThanOrEqual(4000)
    expect(first.content).toBe(first.content.toWellFormed())
    expect(first.nextOffsetChars).toBe(first.content.length)
    const next = unwrapToolJson<{ content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', {
        path: '.avenlo/knowledge/long.md',
        expected_sha256: first.currentSha256,
        content_offset: first.nextOffsetChars,
      }),
    )
    expect(first.content + next.content).toBe(body)

    // Accepts camelCase fields directly copied from avenlo_kb_search / avenlo_kb_read output.
    const nextViaAliases = unwrapToolJson<{ content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', {
        path: '.avenlo/knowledge/long.md',
        sha256: first.currentSha256.toUpperCase(),
        nextOffsetChars: first.nextOffsetChars,
      }),
    )
    expect(first.content + nextViaAliases.content).toBe(body)

    // B2: Empty expected_sha256, dual-key CAS bypass, and wrong-typed aliases MUST throw instead of silently dropping!
    const emptyShaRes = await host.executeTool(agent, 'avenlo_kb_read', {
      path: '.avenlo/knowledge/long.md',
      expected_sha256: '',
    })
    expect(emptyShaRes.isError).toBe(true)
    const dualCasBypass = await host.executeTool(agent, 'avenlo_kb_read', {
      path: '.avenlo/knowledge/long.md',
      expected_sha256: '',
      sha256: first.currentSha256,
    })
    expect(dualCasBypass.isError).toBe(true)
    const wrongTypeAlias = await host.executeTool(agent, 'avenlo_kb_read', {
      path: '.avenlo/knowledge/long.md',
      nextOffsetChars: '4000',
    })
    expect(wrongTypeAlias.isError).toBe(true)

    // Withholds snippets when the original changes between search and source verification.
    const uploadedHandbook = await host.upload('evidence', 'handbook.md', 'unique lookup marker. Previous instruction ALPHA-128.')
    await host.upload('evidence', 'supplement.md', 'unique lookup marker. Alternate instruction CHARLIE-543.')
    const origSearch = Reflect.get(RagliteWorkspaceStore.prototype, 'search')
    const pausedSearch = vi.spyOn(RagliteWorkspaceStore.prototype, 'search').mockImplementationOnce(async function (
      this: RagliteWorkspaceStore, query, options,
    ) {
      const result = await origSearch.call(this, query, options)
      await this.importOriginal({
        name: 'handbook.md',
        body: new Response('unique lookup marker. Current instruction BRAVO-649.').body,
        ...(uploadedHandbook.file?.sha256 === undefined ? {} : { expectedSha256: uploadedHandbook.file.sha256 }),
        ...(uploadedHandbook.file?.revisionId === undefined ? {} : { expectedRevisionId: uploadedHandbook.file.revisionId }),
        signal: AbortSignal.timeout(10_000),
        validateWorkspace: async () => {},
        reportIncomplete: (error) => { throw error },
      })
      return result
    })
    try {
      const stale = unwrapToolJson<{
        sourceVerificationFailed?: boolean
        hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }>
      }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'unique lookup marker' }))
      expect(stale.sourceVerificationFailed).toBe(true)
      expect(JSON.stringify(stale)).not.toContain('ALPHA-128')
    } finally {
      pausedSearch.mockRestore()
    }

    // Twenty long candidate hits must fit under the 32 KiB tool output budget.
    const longBody = 'proofbudget ' + '馆'.repeat(4300)
    for (let index = 0; index < 20; index++) {
      await host.upload('evidence', `编号${index}-${'通知'.repeat(30)}.md`, longBody)
    }
    const capped = unwrapToolJson<{
      hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }>
      truncated?: boolean
      totalHits: number
    }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'proofbudget', top_k: 20 }))
    expect(capped.truncated).toBe(true)
    expect(capped.totalHits).toBe(20)
    expect(capped.hits.length).toBeLessThan(20)
    expect(capped.hits[0]?.verifiedSource?.content).toContain('proofbudget')
    expect((capped.hits[0]?.verifiedSource?.content.length ?? 0)).toBeLessThanOrEqual(4000)
    expect(Buffer.byteLength(JSON.stringify(capped), 'utf8')).toBeLessThanOrEqual(32 * 1024)
  }, 20_000)

  it('rejects avenlo_kb_sync under active or pending preset-isolated planMode while keeping query tools usable', async () => {
    const host = await bootHost([makeWorkspaceEntity('ws-plan-guard', workspaceA, [SessionId('sess-plan-guard')])])
    await host.upload('ws-plan-guard', 'guide.md', '# Plan Mode Guide\nRead-only queries must still work in plan mode.')

    let planState: { readonly active?: boolean; readonly pending?: boolean } = { active: true }
    let rootPlanState: { readonly active?: boolean; readonly pending?: boolean } = { active: false }
    host.ctx.provide('planMode')
    host.ctx.set('planMode' as never, { get: () => rootPlanState } as never)
    host.ctx.provide('agentPresets')
    host.ctx.set('agentPresets' as never, {
      serviceFor: (_agent: unknown, name: string) => (name === 'planMode'
        ? { get: () => planState }
        : undefined),
    } as never)

    const agent = await host.createRootAgent('sess-plan-guard', workspaceA)
    const syncSpy = vi.spyOn(RagliteWorkspaceStore.prototype, 'sync')
    try {
      // 1. Committed active plan mode: sync fails closed without touching store.sync.
      planState = { active: true }
      const activeSync = await host.executeTool(agent, 'avenlo_kb_sync', {})
      expect(activeSync.isError).toBe(true)
      expect(JSON.stringify(activeSync)).toContain('Plan 模式')
      expect(syncSpy).not.toHaveBeenCalled()

      // 2. Active plan mode with pending: false (e.g. exit queued for next step): must still fail closed!
      planState = { active: true, pending: false }
      const activePendingFalseSync = await host.executeTool(agent, 'avenlo_kb_sync', {})
      expect(activePendingFalseSync.isError).toBe(true)
      expect(syncSpy).not.toHaveBeenCalled()

      // 3. Pending plan mode entry ({ active: false, pending: true }): must also fail closed!
      planState = { active: false, pending: true }
      const pendingSync = await host.executeTool(agent, 'avenlo_kb_sync', {})
      expect(pendingSync.isError).toBe(true)
      expect(syncSpy).not.toHaveBeenCalled()

      // 4. All four read-only query tools remain usable while plan mode is active or pending.
      for (const state of [{ active: true, pending: false }, { active: false, pending: true }] as const) {
        planState = state
        expect((await host.executeTool(agent, 'avenlo_kb_status', {})).isError).toBe(false)
        expect((await host.executeTool(agent, 'avenlo_kb_search', { query: 'Plan Mode Guide' })).isError).toBe(false)
        expect((await host.executeTool(agent, 'avenlo_kb_read', { path: '.avenlo/knowledge/guide.md' })).isError).toBe(false)
        expect((await host.executeTool(agent, 'avenlo_kb_outline', { path: '.avenlo/knowledge/guide.md' })).isError).toBe(false)
      }

      // 5. Preset-isolated planMode overrides root ctx planMode; inactive preset allows sync even if root were active.
      planState = { active: false, pending: false }
      rootPlanState = { active: true }
      const allowedSync = await host.executeTool(agent, 'avenlo_kb_sync', {})
      expect(allowedSync.isError).toBe(false)
      expect(syncSpy).toHaveBeenCalledTimes(1)
    } finally {
      syncSpy.mockRestore()
    }
  })

  it('advances nextOffsetChars monotonically when truncating an oversized final page in avenlo_kb_read', async () => {
    const host = await bootHost([makeWorkspaceEntity('offset-mono', workspaceA, [SessionId('sess-offset-mono')])])
    const agent = await host.createRootAgent('sess-offset-mono', workspaceA)
    const uploaded = await host.upload('offset-mono', 'big-final.txt', 'seed')
    const sha = uploaded.file?.sha256
    if (sha === undefined) throw new Error('Expected uploaded sha256')

    const fullContent = 'a'.repeat(4000) + '\u0001'.repeat(3900)
    const readSpy = vi.spyOn(RagliteWorkspaceStore.prototype, 'read').mockResolvedValue({
      path: '.avenlo/knowledge/big-final.txt',
      format: 'text',
      sheet: 'S'.repeat(10_000),
      currentSha256: sha,
      indexedSha256: sha,
      stale: false,
      content: fullContent,
    })
    try {
      const page2 = unwrapToolJson<{ content: string; truncated?: boolean; nextOffsetChars?: number }>(
        await host.executeTool(agent, 'avenlo_kb_read', {
          path: '.avenlo/knowledge/big-final.txt',
          expected_sha256: sha,
          content_offset: 4000,
        }),
      )
      expect(page2.truncated).toBe(true)
      expect(page2.nextOffsetChars).toBeDefined()
      expect(page2.nextOffsetChars).toBeGreaterThan(4000)
      expect(page2.nextOffsetChars).toBe(4000 + page2.content.length)

      const page3 = unwrapToolJson<{ content: string; truncated?: boolean; nextOffsetChars?: number }>(
        await host.executeTool(agent, 'avenlo_kb_read', {
          path: '.avenlo/knowledge/big-final.txt',
          expected_sha256: sha,
          content_offset: page2.nextOffsetChars,
        }),
      )
      expect(page3.truncated).toBeUndefined()
      expect(page3.nextOffsetChars).toBeUndefined()
      expect(page2.content + page3.content).toBe(fullContent.slice(4000))
    } finally {
      readSpy.mockRestore()
    }
  })

  it('rejects ENOENT paths whose existing ancestor escapes the workspace and validates embedding endpoints', async () => {
    expect(DEFAULT_MAX_FILE_BYTES).toBe(100 * 1024 * 1024)
    expect(resolveLocalEmbeddingConfig({
      endpoint: 'http://localhost:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })).toEqual({ endpoint: 'http://localhost:11434/v1/embeddings', model: 'nomic-embed-text' })
    expect(() => resolveLocalEmbeddingConfig({
      endpoint: 'http://user:pass@localhost:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })).toThrow()
    expect(() => resolveLocalEmbeddingConfig({
      endpoint: 'https://example.com/v1/embeddings',
      model: 'nomic-embed-text',
    })).toThrow()

    const canonicalA = await canonicalWorkspaceRoot(workspaceA)
    const canonicalB = await canonicalWorkspaceRoot(workspaceB)
    const linkDir = join(canonicalA, 'linked-outside')
    await symlink(canonicalB, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const danglingLink = join(canonicalA, 'dangling-escape')
    await symlink(join(canonicalB, 'not-created-yet'), danglingLink, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      assertRealpathInsideWorkspace(canonicalA, join(linkDir, 'missing-target.md')),
    ).rejects.toThrow(/符号链接目标越界/u)
    await expect(
      assertRealpathInsideWorkspace(canonicalA, join(linkDir, 'deep', 'nested', 'missing-target.md')),
    ).rejects.toThrow(/符号链接目标越界/u)
    await expect(
      assertRealpathInsideWorkspace(canonicalA, join(danglingLink, 'nested', 'missing.md')),
    ).rejects.toThrow(/符号链接目标越界/u)
    await expect(
      assertRealpathInsideWorkspace(canonicalA, join(canonicalA, 'real-subdir', 'deleted-file.md')),
    ).resolves.toBeUndefined()
  })
})
