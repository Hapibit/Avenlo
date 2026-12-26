import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { memoryId } from '../src/durable.ts'
import * as memory from '../src/index.ts'
import { createBM25Index } from '../src/bm25.ts'
import { defaultScope, defaultScopeKind } from '../src/evolution.ts'
import { MemoryStore } from '../src/store.ts'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { readCoreMemoryWatermarks } from '../src/core-memory-dao.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { readCoreMemoryDoc, seedCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool, getOwnerMemoryUi } from './memory-test-helpers.ts'

const writeTracker = vi.hoisted(() => ({
  writes: [] as string[],
  failRecentWrite: false,
}))

vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return {
    ...actual,
    async writeFileAtomic(filename: string, content: string | Uint8Array, options: import('@deepseek-ai/dsh-atomic-write').WriteFileAtomicOptions) {
      writeTracker.writes.push(filename)
      if (writeTracker.failRecentWrite && filename.endsWith('recent.json')) {
        throw new Error('simulated recent write failure')
      }
      return actual.writeFileAtomic(filename, content, options)
    },
  }
})

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  writeTracker.writes = []
  writeTracker.failRecentWrite = false
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-hybrid-'))
  cleanup.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-hybrid-')) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class WorkAdapter extends LlmAdapter {
  nextCall: { name: string; arguments: object } | undefined
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.nextCall !== undefined) {
      const call = this.nextCall
      this.nextCall = undefined
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('work-call-1'), name: call.name, arguments: JSON.stringify(call.arguments) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('splits camelCase identifiers and blends preference boost in BM25 lexical ranking', () => {
  const docs = [
    { id: 'camel', content: '使用 refreshAuthToken 处理会话续期', boost: 0 },
    { id: 'boosted', content: '使用 legacyTokenHelper 兼容旧逻辑', boost: 50 },
    { id: 'plain', content: '使用 simpleTokenHelper 兼容旧逻辑', boost: 0 },
  ]
  const search = createBM25Index(docs)
  expect(search('auth refresh').map(item => item.id)).toEqual(['camel'])
  expect(search('token helper').map(item => item.id)).toEqual(['boosted', 'plain', 'camel'])
})

it('mounts registerExperienceTools in production apply() for live root Agents and blocks child Agents', async () => {
  const root = await tempDir()
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })),
  }))
  ctx.tools.register(defineTool({
    name: 'demo_build',
    description: 'Build demo project.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute() { return { text: 'ok' } },
  }))
  await ctx.plugin(memory)
  const adapter = new WorkAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('exp-prod-root'), { provider: 'mock', model: 'mock' })

  adapter.nextCall = { name: 'demo_build', arguments: {} }
  agent.followup(createUserMessage({ content: [{ type: 'text', text: '构建示例工程' }], source: { kind: 'user', rpcId: 'human-1' } }))
  await agent.whenIdle()

  const listed = await executeSingleTool(ctx, {
    name: 'avenlo_memory_experience',
    callId: ToolCallId('exp-list'),
    arguments: { action: 'list' },
    agent,
    signal: new AbortController().signal,
  })
  expect(listed.isError).toBe(false)
  const payload = JSON.parse((listed.value as { result: string }).result) as {
    candidates: { id: string; toolName: string; allowsShared: boolean }[]
  }
  expect(payload.candidates).toEqual([expect.objectContaining({ toolName: 'demo_build', allowsShared: true })])

  const saved = await executeSingleTool(ctx, {
    name: 'avenlo_memory_experience',
    callId: ToolCallId('exp-save'),
    arguments: { action: 'remember', candidate_id: payload.candidates[0]!.id, category: 'shared_experience' },
    agent,
    signal: new AbortController().signal,
  })
  expect(saved.isError).toBe(false)

  const child = await ctx.agents.create({ sessionId: SessionId('exp-prod-child'), meta: { parentSession: agent.session.id, origin: 'subagent' }, agentOptions: { provider: 'mock', model: 'mock' } })
  const childAttempt = await executeSingleTool(ctx, {
    name: 'avenlo_memory_experience',
    callId: ToolCallId('exp-child'),
    arguments: { action: 'list' },
    agent: child.agent,
    signal: new AbortController().signal,
  })
  expect(childAttempt.isError).toBe(true)
  await child.dispose()
})

it('atomically commits forget across memories and recent notes in avenlo-core.sqlite and blocks stale cross-instance references', async () => {
  const dir = await tempDir()
  const storeA = await MemoryStore.open(dir)
  const storeB = await MemoryStore.open(dir)
  const view = { sessionId: SessionId('lock-order-s1') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' as const }
  const saved = (await storeA.remember({ category: 'user_fact', text: '用户喜欢铁观音', source, scope: { kind: 'global' } }, view)).record!
  await storeA.appendRecent({ text: '刚聊到喜欢铁观音', source, sharing: 'shared', memoryIds: [saved.id] })

  await storeA.forget(saved.id)
  await expect(stat(join(dir, 'memories.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(join(dir, 'recent.json'))).rejects.toMatchObject({ code: 'ENOENT' })

  // If another instance tries to append a recent note referencing the deleted memory, mutateRecent reads latest SQLite state and rejects.
  await expect(storeB.appendRecent({
    text: '陈旧实例试图引用已删记忆',
    source: { ...source, seqs: [2] },
    sharing: 'session',
    memoryIds: [saved.id],
  })).rejects.toThrow(/invalid|不可见|已删|unapproved/iu)

  // Atomic forget clears both primary record and linked recent note in one SQLite transaction.
  const second = (await storeA.remember({ category: 'user_fact', text: '用户喜欢普洱', source: { ...source, seqs: [3] }, scope: { kind: 'global' } }, view)).record!
  await storeA.appendRecent({ text: '刚聊到普洱', source: { ...source, seqs: [3] }, sharing: 'shared', memoryIds: [second.id] })
  await storeA.forget(second.id)
  storeA.close()
  storeB.close()
  const reopened = await MemoryStore.open(dir)
  expect(reopened.get(second.id)).toBeUndefined()
  expect(reopened.recentNotes(view)).toEqual([])
  reopened.close()
})

it('performs lock-free hybrid RRF recall when embedding is configured, falls back transparently, and invalidates vectors on mutations', async () => {
  const dir = await tempDir()
  const view = { sessionId: SessionId('hybrid-s1') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' as const }

  // Unconfigured store makes zero network calls and reports keyword mode.
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const plainStore = await MemoryStore.open(dir)
  await plainStore.remember({ category: 'user_fact', text: '周末常去西湖骑车', source, scope: { kind: 'global' } }, view)
  const keywordOnly = await plainStore.recallDetailed('骑车', view)
  expect(keywordOnly.mode).toBe('keyword')
  expect(keywordOnly.records).toHaveLength(1)
  expect(fetchSpy).not.toHaveBeenCalled()

  // Configured store runs embeddings outside the writer lock so concurrent writes do not block.
  let releaseQueryEmbed!: () => void
  const queryEmbedStarted = Promise.withResolvers<undefined>()
  const queryGate = new Promise<void>((resolve) => { releaseQueryEmbed = resolve })
  const vectors: Record<string, number[]> = {
    '周末常去西湖骑车': [0.95, 0.05],
    '平时用 Neovim 写代码': [0.05, 0.95],
    '户外运动习惯': [0.98, 0.02],
  }
  const embedCalls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (typeof init.body !== 'string') throw new Error('expected an embedding request JSON string')
    const body: unknown = JSON.parse(init.body)
    if (typeof body !== 'object' || body === null || !('input' in body) || !('dimensions' in body)) {
      throw new Error('invalid embedding fixture request')
    }
    const rawInput = body.input
    const inputs = typeof rawInput === 'string'
      ? [rawInput]
      : Array.isArray(rawInput) && rawInput.every((item): item is string => typeof item === 'string')
        ? rawInput
        : null
    if (inputs === null) throw new Error('invalid embedding fixture input')
    embedCalls.push(...inputs)
    expect(body.dimensions).toBe(2)
    if (inputs.includes('户外运动习惯')) {
      queryEmbedStarted.resolve(undefined)
      await queryGate
    }
    const data = inputs.map((text, index) => ({ index, embedding: vectors[text] ?? [0.5, 0.5] }))
    return new Response(JSON.stringify({ data }), { status: 200 })
  }))

  const hybridStore = await MemoryStore.open(dir, {
    embedding: { baseUrl: 'http://127.0.0.1:19999/v1', model: 'embed-test', dimensions: 2 },
  })
  cleanup.push(async () => { hybridStore.close() })
  const coding = (await hybridStore.remember({ category: 'user_fact', text: '平时用 Neovim 写代码', source: { ...source, seqs: [2] }, scope: { kind: 'global' } }, view)).record!

  const recallPromise = hybridStore.recallDetailed('户外运动习惯', view)
  await queryEmbedStarted.promise
  // Writer lock is NOT held while embedding awaits network I/O!
  const concurrentDraft = await hybridStore.propose({ category: 'user_fact', text: '并发草稿不被检索阻塞', source: { ...source, seqs: [3] } })
  expect(concurrentDraft.text).toBe('并发草稿不被检索阻塞')
  releaseQueryEmbed()

  const hybridResult = await recallPromise
  expect(hybridResult.mode).toBe('hybrid')
  expect(hybridResult.records[0]?.text).toBe('周末常去西湖骑车')
  expect(hybridResult.records[0]?.useCount).toBe(2)

  // Correcting a record invalidates its cached vector so the new version is embedded on next recall.
  vectors['平时用 VSCode 写代码'] = [0.1, 0.9]
  await hybridStore.correct({ category: 'user_fact', text: '平时用 VSCode 写代码', source: { ...source, seqs: [4] }, replaces: coding.id, scope: { kind: 'global' } }, view)
  embedCalls.length = 0
  await hybridStore.recallDetailed('编辑器', view)
  expect(embedCalls).toContain('平时用 VSCode 写代码')

  // Network failure transparently falls back to keyword results without throwing.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream down', { status: 503 })))
  const fallback = await hybridStore.recallDetailed('骑车', view)
  expect(fallback.mode).toBe('keyword')
  expect(fallback.records.map(r => r.text)).toContain('周末常去西湖骑车')
})

it('reopens only current scoped embeddings without re-embedding the stored records', async () => {
  const dir = await tempDir()
  const view = { sessionId: SessionId('vector-reopen-a') }
  const otherView = { sessionId: SessionId('vector-reopen-b') }
  const scope = { kind: 'session', sessionId: view.sessionId } as const
  const source = { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' as const }
  const limits = { embedding: { baseUrl: 'http://127.0.0.1:19999/v1', model: 'embed-test', dimensions: 2 } }
  const embedInputs: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '')
    if (typeof body !== 'object' || body === null || !('input' in body)) {
      throw new Error('invalid embedding fixture request')
    }
    const rawInput = body.input
    const inputs = typeof rawInput === 'string'
      ? [rawInput]
      : Array.isArray(rawInput) && rawInput.every((item): item is string => typeof item === 'string')
        ? rawInput
        : null
    if (inputs === null) throw new Error('invalid embedding fixture input')
    embedInputs.push(...inputs)
    return new Response(JSON.stringify({
      data: inputs.map((_, index) => ({ index, embedding: [1, 0] })),
    }), { status: 200 })
  }))
  const store = await MemoryStore.open(dir, limits)
  cleanup.push(async () => { store.close() })
  const old = (await store.remember({ category: 'user_fact', text: '仓库使用 pnpm', source, scope }, view)).record!
  await store.recallDetailed('项目的包管理器', view)
  const corrected = (await store.correct({
    category: 'user_fact', text: '仓库使用 npm', source: { ...source, seqs: [2] }, scope, replaces: old.id,
  }, view)).record!
  await store.recallDetailed('项目的包管理器', view)
  embedInputs.length = 0

  const reopened = await MemoryStore.open(dir, limits)
  cleanup.push(async () => { reopened.close() })
  const recalled = await reopened.recallDetailed('团队依赖安装工具', view)
  expect(recalled.mode).toBe('hybrid')
  expect(recalled.records.map(record => record.id)).toEqual([corrected.id])
  expect(embedInputs).toEqual(['团队依赖安装工具'])
  expect((await reopened.recallDetailed('团队依赖安装工具', otherView)).records).toEqual([])
  expect(embedInputs).toEqual(['团队依赖安装工具'])

  await reopened.forget([corrected.id], undefined, [corrected], view)
  const afterForget = await MemoryStore.open(dir, limits)
  cleanup.push(async () => { afterForget.close() })
  expect((await afterForget.recallDetailed('团队依赖安装工具', view)).records).toEqual([])
  expect(embedInputs).toEqual(['团队依赖安装工具'])
})

it('keeps planning recall read-only and persists its candidate after ordinary recall', async () => {
  const dir = await tempDir(), view = { sessionId: SessionId('readonly-vector') }
  const limits = { embedding: { baseUrl: 'http://127.0.0.1:19999/v1', model: 'embed-test', dimensions: 2 } }
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '') as { input: string | string[] }
    const count = Array.isArray(body.input) ? body.input.length : 1
    return new Response(JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({ index, embedding: [1, 0] })),
    }))
  })
  vi.stubGlobal('fetch', request)
  const store = await MemoryStore.open(dir, limits)
  cleanup.push(async () => { store.close() })
  await store.remember({ category: 'user_fact', text: '周末去徒步',
    source: { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' } }, view)
  await store.recallDetailed('户外休闲', view, undefined, 5, undefined, { readOnly: true })
  await expect(stat(join(dir, 'memory-vectors.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' })

  await store.recallDetailed('户外休闲', view)
  const reopened = await MemoryStore.open(dir, limits)
  cleanup.push(async () => { reopened.close() })
  request.mockClear()
  await reopened.recallDetailed('户外休闲', view)
  expect(request).toHaveBeenCalledTimes(1)
})

it('allows an approved global override for temporal text and keeps unbound project facts in the current session', async () => {
  const dir = await tempDir()
  const store = await MemoryStore.open(dir)
  const unboundView = { sessionId: SessionId('no-workspace-session') }

  // Project facts remain private to the current session until it has an official workspace.
  expect(defaultScopeKind('这个项目使用 pnpm 构建')).toBe('workspace')
  expect(defaultScope('这个项目使用 pnpm 构建', unboundView)).toEqual({ kind: 'session', sessionId: unboundView.sessionId })
  const savedProject = await store.remember({
    category: 'user_fact',
    text: '这个项目使用 pnpm 构建',
    source: { sessionId: unboundView.sessionId, seqs: [1], detail: '原话', nature: 'reported' },
  }, unboundView)
  expect(savedProject.record?.scope).toEqual({ kind: 'session', sessionId: unboundView.sessionId })

  // Temporal text without expiresAt recommends session by default, but allows explicit global through tool confirmation.
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  let confirmations = 0
  ctx.on('user-questions/request', async (request) => {
    confirmations++
    return { answers: request.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })) }
  })
  await ctx.plugin(memory)
  const adapter = new WorkAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('relax-root'), { provider: 'mock', model: 'mock' })

  adapter.nextCall = {
    name: 'avenlo_memory_remember',
    arguments: { category: 'user_fact', text: '我最近在系统学习 Rust', detail: '原话', nature: 'reported', scope: 'global' },
  }
  agent.followup(createUserMessage({ content: [{ type: 'text', text: '记住我最近在系统学习 Rust' }], source: { kind: 'user', rpcId: 'u-relax' } }))
  await agent.whenIdle()
  expect(confirmations).toBe(1)
  const reopened = await MemoryStore.open(join(dir, 'avenlo'))
  expect(reopened.listApproved({ sessionId: SessionId('another-session') }).map(r => r.text)).toContain('我最近在系统学习 Rust')
})

it('supports unsharing and deleting individual RecentNote items and requires confirmation on cross-session global->session downgrade', async () => {
  const dir = await tempDir()
  const store = await MemoryStore.open(dir)
  const sessionA = SessionId('origin-a')
  const sessionB = SessionId('other-b')
  const sourceA = { sessionId: sessionA, seqs: [1], detail: '会话A原话', nature: 'reported' as const }

  const globalFromA = (await store.remember({
    category: 'user_fact', text: '喜欢手冲咖啡', source: sourceA, scope: { kind: 'global' },
  }, { sessionId: sessionA })).record!

  // Downgrading A's global memory to A's own session does not silently swallow A's visibility -> no confirmation required in owner preview.
  const sameSessionPlan = store.prepareOwner({ kind: 'changeScope', id: globalFromA.id, scope: { kind: 'session', sessionId: sessionA } }, new AbortController().signal)
  expect(sameSessionPlan.requiresConfirmation).toBe(false)
  store.cancelOwner(sameSessionPlan.id)

  // Downgrading A's global memory to B's session WOULD swallow A's visibility -> MUST require confirmation!
  const crossSessionPlan = store.prepareOwner({ kind: 'changeScope', id: globalFromA.id, scope: { kind: 'session', sessionId: sessionB } }, new AbortController().signal)
  expect(crossSessionPlan.requiresConfirmation).toBe(true)
  store.cancelOwner(crossSessionPlan.id)

  // RecentNote unshare and single-item delete.
  const note = await store.appendRecent({ text: '刚刚一起调通了接口', source: { ...sourceA, seqs: [2] }, sharing: 'shared' }, undefined, { sessionId: sessionA }, '刚刚一起调通了接口', true)
  expect(store.recentNotes({ sessionId: sessionB }).map(n => n.id)).toEqual([note.id])
  const unshared = await store.unshareRecentNote(note.id, undefined, { sessionId: sessionB })
  expect(unshared.sharing).toBe('session')
  expect(store.recentNotes({ sessionId: sessionB })).toEqual([])
  expect(store.recentNotes({ sessionId: sessionA }).map(n => n.id)).toEqual([note.id])
  expect(await store.removeRecentNote(note.id, undefined, { sessionId: sessionA })).toBe(true)
  expect(store.recentNotes({ sessionId: sessionA })).toEqual([])
})

it('uses hybrid-partial on cold start with 40 active memories under maxNewEmbeddings=32, then upgrades to hybrid', async () => {
  const dir = await tempDir()
  const view = { sessionId: SessionId('cold-start-40') }
  const source = { sessionId: view.sessionId, seqs: [1], detail: '批量导入测试', nature: 'reported' as const }
  const embedInputs: string[] = []
  let batchHttpRequests = 0
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    batchHttpRequests += 1
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '') as { input: string | string[] }
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    embedInputs.push(...inputs)
    return new Response(JSON.stringify({
      data: inputs.map((text, index) => ({
        index,
        embedding: text.includes('关键词目标') || text.includes('语义目标') ? [1, 0] : [0, 1],
      })),
    }), { status: 200 })
  }))

  const store = await MemoryStore.open(dir, {
    embedding: { baseUrl: 'http://127.0.0.1:19999/v1', model: 'embed-test', dimensions: 2 },
  })
  try {
    for (let i = 0; i < 40; i++) {
      const text = i === 10 ? '第10条 语义目标 喜欢手摇磨豆' : i === 38 ? '第38条 关键词目标 黑胶唱片收藏' : `第${i}条 普通生活琐事`
      await store.remember({ category: 'user_fact', text, source: { ...source, seqs: [i + 1] }, scope: { kind: 'global' } }, view)
    }

    const first = await store.recallDetailed('黑胶唱片 语义目标', view, undefined, 5)
    expect(first.mode).toBe('hybrid-partial')
    expect(first.embedded).toBe(31)
    expect(first.missing).toBe(9)
    expect(first.complete).toBe(false)
    expect(embedInputs).toHaveLength(32)
    expect(batchHttpRequests).toBe(3)
    expect(first.records.some(row => row.text.includes('第10条'))).toBe(true)
    expect(first.records.some(row => row.text.includes('第38条'))).toBe(true)

    embedInputs.length = 0
    batchHttpRequests = 0
    const second = await store.recallDetailed('黑胶唱片 语义目标', view, undefined, 5)
    expect(second.mode).toBe('hybrid')
    expect(second.embedded).toBe(40)
    expect(second.missing).toBe(0)
    expect(second.complete).toBe(true)
    expect(embedInputs).toHaveLength(10)
    expect(batchHttpRequests).toBe(2)
  } finally {
    store.close()
  }
}, 15_000)

it('allows read-only avenlo_memory_search in plan mode with zero disk writes and blocks memory mutations', async () => {
  const root = await tempDir()
  const avenloDir = join(root, 'avenlo')
  const coreDbPath = resolveCoreDbPath(avenloDir)
  const initialAt = '2026-10-01T00:00:00.000Z'
  const expiredId = memoryId('expired-study-fact')
  const activeId1 = memoryId('active-study-fact-1')
  const activeId2 = memoryId('active-study-fact-2')
  const source = { sessionId: SessionId('seed-session'), seqs: [1], detail: '原话', nature: 'reported' as const }
  seedCoreMemoryDoc(avenloDir, {
    format: 2,
    drafts: [],
    records: [
      {
        id: expiredId,
        factId: expiredId,
        category: 'user_fact',
        text: '昨天在书房临时开会',
        source,
        scope: { kind: 'global' },
        createdAt: initialAt,
        lastUsedAt: initialAt,
        useCount: 0,
        expiresAt: '2026-10-02T00:00:00.000Z',
        status: 'active',
        approvedBy: 'direct',
      },
      {
        id: activeId1,
        factId: activeId1,
        category: 'user_fact',
        text: '平时喜欢在书房喝手冲咖啡',
        source: { ...source, seqs: [2] },
        scope: { kind: 'global' },
        createdAt: initialAt,
        lastUsedAt: initialAt,
        useCount: 0,
        status: 'active',
        approvedBy: 'direct',
      },
      {
        id: activeId2,
        factId: activeId2,
        category: 'user_fact',
        text: '书房里常备机械键盘',
        source: { ...source, seqs: [3] },
        scope: { kind: 'global' },
        createdAt: initialAt,
        lastUsedAt: initialAt,
        useCount: 0,
        status: 'active',
        approvedBy: 'direct',
      },
    ],
    approvals: [],
    evolutions: [],
    cautious: false,
  })
  const probeDb = openCoreDb(coreDbPath)
  const initialDocRev = readCoreMemoryWatermarks(probeDb).docRev
  probeDb.close()

  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  await ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
  await ctx.plugin(memory)
  ctx.llm.registerAdapter(['mock'], new WorkAdapter())
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('plan-memory-root'), { provider: 'mock', model: 'mock' })
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '记住我在书房看书' }],
    source: { kind: 'user', rpcId: 'human-plan-memory' },
  }), { surfaceOp: 'append' })

  writeTracker.writes = []
  ctx.planMode.set(agent, true)

  const searched = await executeSingleTool(ctx, {
    name: 'avenlo_memory_search',
    callId: ToolCallId('plan-memory-search'),
    arguments: { query: '书房', limit: 2 },
    agent,
    signal: new AbortController().signal,
  })
  expect(searched.isError).toBe(false)
  expect(searched.value).toHaveProperty('mode', 'keyword')
  const payload = JSON.parse((searched.value as { result: string }).result) as {
    mode: string
    records: { id: string; category: string; text: string; useCount: number; lastUsedAt: string }[]
  }
  expect(payload.mode).toBe('keyword')
  expect(searched.value).toHaveProperty('records', payload.records.map(({ id, category, text, useCount, lastUsedAt }) => ({
    id, category, text, useCount, lastUsedAt,
  })))
  expect(payload.records.map(r => r.id).sort()).toEqual([activeId1, activeId2].sort())
  for (const record of payload.records) {
    expect(record.useCount).toBe(0)
    expect(record.lastUsedAt).toBe(initialAt)
  }

  const limitedSearch = await executeSingleTool(ctx, {
    name: 'avenlo_memory_search',
    callId: ToolCallId('plan-memory-search-limited'),
    arguments: { query: '书房', limit: 1 },
    agent,
    signal: new AbortController().signal,
  })
  expect(limitedSearch.isError).toBe(false)
  const limitedPayload = JSON.parse((limitedSearch.value as { result: string }).result) as { records: { id: string }[] }
  expect(limitedPayload.records).toHaveLength(1)

  expect(writeTracker.writes).toEqual([])
  expect(readCoreMemoryWatermarks(openCoreDb(coreDbPath)).docRev).toBe(initialDocRev)
  await expect(stat(join(avenloDir, 'memory', 'memories.json'))).rejects.toMatchObject({ code: 'ENOENT' })

  for (const [name, args] of [
    ['avenlo_memory_remember', { category: 'user_fact', text: '我在书房看书', detail: '原话', nature: 'reported' }],
    ['avenlo_memory_correct', { category: 'user_fact', text: '我在书房看书', detail: '原话', nature: 'reported', replaces: activeId1 }],
    ['avenlo_memory_draft', { category: 'user_fact', text: '我在书房看书', detail: '原话', nature: 'reported' }],
    ['avenlo_memory_review', { ids: [activeId1] }],
    ['avenlo_memory_forget', { ids: [activeId1] }],
    ['avenlo_recent_note', { text: '在书房看书', detail: '原话', sharing: 'session' }],
  ] as const) {
    const blocked = await executeSingleTool(ctx, {
      name,
      callId: ToolCallId(`plan-blocked-${name}`),
      arguments: args,
      agent,
      signal: new AbortController().signal,
    })
    expect(blocked.isError, name).toBe(true)
  }
  expect(writeTracker.writes).toEqual([])

  ctx.planMode.set(agent, false)
  const afterExit = await executeSingleTool(ctx, {
    name: 'avenlo_memory_search',
    callId: ToolCallId('after-plan-memory-search'),
    arguments: { query: '书房', limit: 2 },
    agent,
    signal: new AbortController().signal,
  })
  expect(afterExit.isError).toBe(false)
  const updatedPayload = JSON.parse((afterExit.value as { result: string }).result) as {
    records: { id: string; useCount: number }[]
  }
  expect(updatedPayload.records.map(r => r.useCount)).toEqual([1, 1])
  expect(readCoreMemoryWatermarks(openCoreDb(coreDbPath)).docRev).toBeGreaterThan(initialDocRev)
  const disk = readCoreMemoryDoc(avenloDir).memories
  expect(disk.format).toBe(2)
  expect(disk.records.find(r => r.id === expiredId)?.status).toBe('expired')
  closeCoreDb(coreDbPath)
})

it('reverts corrections via undoIn without deleting old fact roots, soft-deletes pure additions, short-circuits pruneRecent, and emits avenlo/memory-changed', async () => {
  const root = await tempDir()
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  const emittedKinds: string[] = []
  ctx.on('avenlo/memory-changed', (detail) => {
    emittedKinds.push(detail.kind)
  })
  await ctx.plugin(memory)
  const adapter = new WorkAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const rootAgent = await loop.create(SessionId('revert-root'), { provider: 'mock', model: 'mock' })
  const childHandle = await ctx.agents.create({
    sessionId: SessionId('revert-subagent'),
    meta: { parentSession: rootAgent.session.id, origin: 'subagent' },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  cleanup.push(() => childHandle.dispose())

  const uiRemote = getOwnerMemoryUi(ctx)
  const sig = new AbortController().signal

  // 1. 纯 remember 新增 + 派生子项 -> revertWrite 走局部软删（仅删自身与直接 derivedFrom，账本完好）
  const pureRes = await uiRemote.remember(rootAgent, '平时习惯用机械键盘', 'user_fact', 'global', undefined, sig)
  if ('cancelled' in pureRes || pureRes.record === undefined) throw new Error('expected active pure record')
  const pureRecord = pureRes.record

  const memDir = join(root, 'avenlo')
  const directStore = await MemoryStore.open(memDir)
  cleanup.push(async () => { directStore.close() })
  const derivedRes = await directStore.remember({
    category: 'shared_experience',
    text: '讨论过轴体选择',
    source: { sessionId: rootAgent.session.id, seqs: [1], detail: '衍生', nature: 'reported' },
    scope: { kind: 'global' },
    derivedFrom: [pureRecord.id],
  }, { sessionId: rootAgent.session.id })
  const derivedId = derivedRes.record!.id

  const revertPure = await uiRemote.revertWrite(rootAgent, pureRecord.id, sig)
  expect(revertPure.kind).toBe('forget')
  expect(revertPure.restored).toEqual([])
  expect(revertPure.affectedIds).toEqual([pureRecord.id, derivedId])
  expect(emittedKinds).toEqual(['revert'])

  // 2. 更正链：remember 旧值 -> correct 新值 -> revertWrite(新值) 走 undoIn 恢复旧值而非连坐删根！
  emittedKinds.length = 0
  const initialCity = await uiRemote.remember(rootAgent, '常住城市是杭州', 'user_fact', 'global', undefined, sig)
  if ('cancelled' in initialCity || initialCity.record === undefined) throw new Error('expected initial city record')
  const correctedCity = await uiRemote.correct(rootAgent, initialCity.record.id, '常住城市是上海', undefined, sig)
  if ('cancelled' in correctedCity || correctedCity.record === undefined) throw new Error('expected corrected city record')
  expect(emittedKinds).toEqual(['correct'])

  const revertCorrection = await uiRemote.revertWrite(rootAgent, correctedCity.record.id, sig)
  expect(revertCorrection.kind).toBe('undo')
  expect(revertCorrection.restored).toHaveLength(1)
  expect(revertCorrection.restored[0]?.text).toBe('常住城市是杭州')
  expect(emittedKinds).toEqual(['correct', 'revert'])

  const afterOverview = await uiRemote.overview(rootAgent, 0, 0, 0, 0, sig)
  expect(afterOverview.approved.map(r => r.text)).toContain('常住城市是杭州')
  expect(afterOverview.approved.map(r => r.text)).not.toContain('常住城市是上海')

  // 3. 显式 undo 与 forget 同样发出对应事件
  const secondCorrection = await uiRemote.correct(
    rootAgent,
    revertCorrection.restored[0]!.id,
    '常住城市是苏州',
    undefined,
    sig,
  )
  if ('cancelled' in secondCorrection || secondCorrection.record === undefined) throw new Error('expected second correction')
  const latestEvo = (await uiRemote.overview(rootAgent, 0, 0, 0, 0, sig)).evolutions.find(
    e => e.newIds.includes(secondCorrection.record!.id) && !e.undone,
  )
  expect(latestEvo).toBeDefined()
  emittedKinds.length = 0
  const undoneRows = await uiRemote.undo(rootAgent, latestEvo!.id, sig)
  expect(emittedKinds).toEqual(['undo'])
  await uiRemote.forget(rootAgent, [undoneRows[0]!.id], sig)
  expect(emittedKinds).toEqual(['undo', 'forget'])

  // 4. turn/end 跳过子代理，且根会话无过期/超额近期要点时 pruneRecent 短路零写盘！
  const pruneSpy = vi.spyOn(MemoryStore.prototype, 'pruneRecent')
  writeTracker.writes = []

  childHandle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'subagent turn' }],
    source: { kind: 'user', rpcId: 'sub-turn-1' },
  }))
  await childHandle.agent.whenIdle()
  expect(pruneSpy).not.toHaveBeenCalled()
  expect(writeTracker.writes.filter(p => p.endsWith('recent.json'))).toEqual([])

  rootAgent.followup(createUserMessage({
    content: [{ type: 'text', text: 'root turn with clean recent notes' }],
    source: { kind: 'user', rpcId: 'root-turn-1' },
  }))
  await rootAgent.whenIdle()
  expect(pruneSpy).toHaveBeenCalledTimes(1)
  expect(writeTracker.writes.filter(p => p.endsWith('recent.json'))).toEqual([])
})
