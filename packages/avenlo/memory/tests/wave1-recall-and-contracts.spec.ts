import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { createBM25Index, MIN_BM25_SCORE, prepareBM25Tokens, STOP_HAN_CHARS } from '../src/bm25.ts'
import {
  BAILIAN_BEIJING_EMBEDDINGS_URL,
  readMemoryBailianKey,
  resolveLocalMemoryEmbedding,
} from '../src/embedding.ts'
import { MemoryStore, MAX_BM25_CACHE, writeRecent } from '../src/store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': { kind: 'avenlo-voice' }
  }
}

class ToolDriverAdapter extends LlmAdapter {
  nextCall: { readonly name: string; readonly args: Record<string, unknown> } | undefined
  lastTools: readonly ToolSchema[] = []
  private seq = 0

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.lastTools = request.tools ?? []
    const call = this.nextCall
    this.nextCall = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`wave1-call-${++this.seq}`),
          name: call.name,
          arguments: JSON.stringify(call.args),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const fn of cleanup.splice(0).reverse()) {
    await fn()
  }
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-wave1-'))
  cleanup.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-mem-wave1-')) {
      throw new Error('unexpected temp path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('Wave 1 Track 3: BM25 Chinese fallback, stop-word noise gate, and 2-tier minExpiresAt cache', () => {
  it('recalls spaceless Chinese questions via low-weight unigram fallback while blocking pure stop-word collisions', () => {
    expect(MIN_BM25_SCORE).toBe(0.35)
    expect(STOP_HAN_CHARS.has('的')).toBe(true)
    expect(STOP_HAN_CHARS.has('吗')).toBe(true)
    expect(STOP_HAN_CHARS.has('茶')).toBe(false)

    // NFKC normalizes fullwidth ASCII/compatibility characters
    const nfkcTokens = prepareBM25Tokens('偏好使用 ＴｙｐｅＳｃｒｉｐｔ 与单丛茶')
    expect(nfkcTokens.some(t => t.term === 'typescript')).toBe(true)
    expect(nfkcTokens.some(t => t.term === 'u:茶' && t.weight === 0.35)).toBe(true)
    expect(nfkcTokens.some(t => t.term === 'u:与')).toBe(false)

    const docs = [
      { id: 'stop-heavy', content: '我的猫是在家里拍的照片，这是去年的记录', boost: 80 },
      { id: 'tea', content: '用户日常偏爱铁观音与凤凰单丛茶', boost: 0 },
      { id: 'cantonese', content: '语音播报默认采用粤语女声', boost: 0 },
    ]
    const search = createBM25Index(docs)

    // Spaceless Chinese question with unigram + bigram overlap hits 'tea' at rank 0 (stop-heavy with boost=80 does NOT hijack rank 0!)
    expect(search('我平时爱喝哪款单丛茶').map(d => d.id)).toEqual(['tea'])
    expect(search('还记得我关于粤语的设置吗').map(d => d.id)).toEqual(['cantonese'])

    // Pure stop-word / function-word queries return 0 hits even against high-boost stop-heavy docs
    expect(search('我的想法是什么呢')).toEqual([])
    expect(search('这是在干什么呀')).toEqual([])
    expect(search('的了是在我有你吗呢吧')).toEqual([])
  })

  it('maintains cross-session isolation, MAX_BM25_CACHE=16 LRU eviction, and automatic minExpiresAt invalidation', async () => {
    vi.useFakeTimers()
    const baseNow = Date.parse('2026-11-22T12:00:00.000Z')
    vi.setSystemTime(baseNow)

    const dir = await createTempDir()
    const wsId = WorkspaceId('ws-shared')
    const store = await MemoryStore.open(dir, {}, sessionId => ({ sessionId, workspaceId: wsId }))
    cleanup.push(() => { store.close() })

    const sA = SessionId('sess-alpha')
    const sB = SessionId('sess-beta')
    const srcA = { sessionId: sA, seqs: [1], detail: '原话A', nature: 'reported' as const }
    const srcB = { sessionId: sB, seqs: [1], detail: '原话B', nature: 'reported' as const }

    await store.remember(
      {
        category: 'user_fact',
        text: '仅限会话A的私有暗号是紫罗兰',
        source: srcA,
        scope: { kind: 'session', sessionId: sA },
      },
      { sessionId: sA, workspaceId: wsId },
    )
    await store.remember(
      {
        category: 'user_fact',
        text: '共享工作区数据库采用 PostgreSQL',
        source: srcB,
        scope: { kind: 'workspace', workspaceId: wsId },
      },
      { sessionId: sB, workspaceId: wsId },
    )
    await store.remember(
      {
        category: 'user_fact',
        text: '临时会议室密码提示是向日葵',
        source: srcA,
        scope: { kind: 'session', sessionId: sA },
        expiresAt: '2026-11-22T12:05:00.000Z',
      },
      { sessionId: sA, workspaceId: wsId },
    )

    // Cross-session isolation on identical workspaceId & query
    expect(store.search('请问私有暗号是什么', undefined, 5, { sessionId: sA, workspaceId: wsId }).map(r => r.text))
      .toContain('仅限会话A的私有暗号是紫罗兰')
    expect(store.search('请问私有暗号是什么', undefined, 5, { sessionId: sB, workspaceId: wsId }))
      .toEqual([])
    expect(store.bm25CacheKeys()).toEqual([
      `${sA}|${wsId}|*`,
      `${sB}|${wsId}|*`,
    ])

    // Before expiresAt (12:04:00Z), temporary memory is returned from cache
    vi.setSystemTime(Date.parse('2026-11-22T12:04:00.000Z'))
    expect(store.search('临时会议室是什么花', undefined, 5, { sessionId: sA, workspaceId: wsId }).map(r => r.text))
      .toContain('临时会议室密码提示是向日葵')

    // Past expiresAt (12:05:01Z), without any disk write or settleExpirations, minExpiresAt invalidates cache automatically!
    vi.setSystemTime(Date.parse('2026-11-22T12:05:01.000Z'))
    expect(store.search('临时会议室是什么花', undefined, 5, { sessionId: sA, workspaceId: wsId }))
      .toEqual([])

    // Bounded LRU at MAX_BM25_CACHE = 16
    expect(MAX_BM25_CACHE).toBe(16)
    for (let i = 0; i < 20; i++) {
      const sid = SessionId(`lru-session-${String(i).padStart(2, '0')}`)
      store.search('共享工作区用什么数据库', undefined, 5, { sessionId: sid, workspaceId: wsId })
    }
    const keys = store.bm25CacheKeys()
    expect(keys).toHaveLength(16)
    expect(keys[0]).toBe(`lru-session-04|${wsId}|*`)
    expect(keys[15]).toBe(`lru-session-19|${wsId}|*`)

    // Touching lru-session-04 promotes it to MRU
    store.search('共享工作区用什么数据库', undefined, 5, { sessionId: SessionId('lru-session-04'), workspaceId: wsId })
    expect(store.bm25CacheKeys().at(-1)).toBe(`lru-session-04|${wsId}|*`)

    // notifyConfigChanged / changed() clears the view cache
    store.notifyConfigChanged()
    expect(store.bm25CacheKeys()).toEqual([])
  })
})

describe('Wave 1 Track 3: Volatile embedding hot-switch, Bailian key resolution, and 3-scope zero-network short-circuit', () => {
  it('enforces loopback-only local endpoints and resolves Bailian keys in strict priority order', async () => {
    expect(resolveLocalMemoryEmbedding({ endpoint: 'http://127.0.0.1:11434/v1/', model: 'bge-m3', dimensions: 1024 }))
      .toEqual({ endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'bge-m3', dimensions: 1024 })
    expect(resolveLocalMemoryEmbedding({ endpoint: 'http://[::1]:8080/v1/embeddings', model: 'nomic' }))
      .toEqual({ endpoint: 'http://[::1]:8080/v1/embeddings', model: 'nomic' })

    for (const bad of [
      { endpoint: 'https://api.openai.com/v1', model: 'text-embedding-3-small' },
      { endpoint: 'http://192.168.1.10:11434/v1', model: 'bge' },
      { endpoint: 'http://user:secret@127.0.0.1:11434/v1', model: 'bge' },
      { endpoint: 'http://127.0.0.1:11434/v1?token=1', model: 'bge' },
      { endpoint: 'http://127.0.0.1:11434/v1', model: '   ' },
      { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge', dimensions: 9000 },
    ]) {
      expect(() => resolveLocalMemoryEmbedding(bad)).toThrow()
    }

    // Priority: credentialRef('DASHSCOPE_API_KEY') -> avenlo-voice/aliyun -> dsh-livevoice/aliyun -> env
    const env = { DASHSCOPE_API_KEY: 'env-key' }
    const resolveRef = vi.fn<CredentialProvider['resolve']>()
    const readRecord = vi.fn<CredentialProvider['readRecord']>()

    resolveRef.mockResolvedValueOnce({ value: '  model-ref-key  ', source: 'stored' })
    await expect(readMemoryBailianKey({ resolve: resolveRef, readRecord }, env)).resolves.toBe('model-ref-key')
    expect(resolveRef).toHaveBeenCalledWith('DASHSCOPE_API_KEY')
    expect(readRecord).not.toHaveBeenCalled()

    resolveRef.mockResolvedValueOnce(undefined)
    readRecord.mockResolvedValueOnce({ kind: 'api-key', key: 'voice-current-key' })
    await expect(readMemoryBailianKey({ resolve: resolveRef, readRecord }, env)).resolves.toBe('voice-current-key')
    expect(readRecord).toHaveBeenLastCalledWith('avenlo-voice/aliyun')

    resolveRef.mockRejectedValueOnce(new Error('ref unavailable'))
    readRecord
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ kind: 'api-key', key: 'voice-legacy-key' })
    await expect(readMemoryBailianKey({ resolve: resolveRef, readRecord }, env)).resolves.toBe('voice-legacy-key')
    expect(readRecord).toHaveBeenLastCalledWith('dsh-livevoice/aliyun')

    resolveRef.mockResolvedValueOnce(undefined)
    readRecord.mockResolvedValue(undefined)
    await expect(readMemoryBailianKey({ resolve: resolveRef, readRecord }, env)).resolves.toBe('env-key')
  })

  it('short-circuits with 0 network calls when cloudCandidates is empty, retains unauthorized local hits, and hot-switches without restart', async () => {
    const root = await createTempDir()
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('DASHSCOPE_API_KEY', 'synthetic-bailian-key')

    const fetchCalls: Array<{ readonly url: string; readonly inputs: readonly string[]; readonly redirect?: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { input: string | string[] }
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      fetchCalls.push({ url, inputs, ...(init.redirect === undefined ? {} : { redirect: init.redirect }) })
      return new Response(JSON.stringify({
        data: inputs.map((text, index) => ({
          index,
          embedding: text.includes('网关') || text.includes('反向代理') ? [0.99, 0.01] : [0.01, 0.99],
        })),
      }), { status: 200 })
    }))

    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)

    const registeredWorkspaces = new Map<
      string,
      { readonly id: ReturnType<typeof WorkspaceId>; readonly sessionIds: ReturnType<typeof SessionId>[] }
    >()
    const wsId = WorkspaceId('ws-auth-1')
    const rootSessionId = SessionId('privacy-root')
    registeredWorkspaces.set(wsId, { id: wsId, sessionIds: [rootSessionId] })
    ctx.provide('workspaceRegistry' as never, {
      list: () => [...registeredWorkspaces.values()],
      get: (id: string) => registeredWorkspaces.get(id),
    } as never)

    let liveMode: memory.MemoryEmbeddingMode = 'bailian'
    let liveBailian: memory.MemoryBailianEmbeddingSettings = {
      region: 'beijing',
      model: 'text-embedding-v4',
      authorizeGlobal: false,
      authorizeSession: false,
      workspaceIds: [],
    }
    const volatileMode: Volatile<memory.MemoryEmbeddingMode | undefined> = { get: () => liveMode }
    const volatileBailian: Volatile<Partial<memory.MemoryBailianEmbeddingSettings> | undefined> = { get: () => liveBailian }

    await memory.apply(ctx, {
      embeddingMode: volatileMode as never,
      bailianEmbedding: volatileBailian as never,
    })

    const adapter = new ToolDriverAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })
    const remote = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    // Save 1 global private memory + 1 session private memory
    await remote.remember(agent, '私人银行卡备注习惯是青松', 'user_fact', 'global', undefined, sig)
    await remote.remember(agent, '仅当前对话备注暗号白桦', 'user_fact', 'session', undefined, sig)

    // 1. All 3 scopes unauthorized -> 0 network requests! Query NEVER sent to Bailian, local lexical hit still returned!
    const searchRes1 = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('search-unauth-1'),
      arguments: { query: '青松' },
      agent,
      signal: sig,
    })
    expect(searchRes1.isError).toBe(false)
    expect(fetchCalls).toEqual([])
    const out1 = searchRes1.value as { mode: string; reason?: string; records: Array<{ text: string }> }
    expect(out1.mode).toBe('keyword')
    expect(out1.reason).toBe('cloud-scope-unauthorized')
    expect(out1.records.map(r => r.text)).toEqual(['私人银行卡备注习惯是青松'])

    // 2. Authorize workspace ws-auth-1 ONLY (still 0 workspace memories!) -> STILL 0 network requests!
    liveBailian = { ...liveBailian, workspaceIds: [wsId] }
    ctx.emit('loader/volatile-update', [['bailianEmbedding']])

    await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('search-unauth-2'),
      arguments: { query: '机密私人问题不外发' },
      agent,
      signal: sig,
    })
    expect(fetchCalls).toEqual([])

    // 3. Add a workspace memory in ws-auth-1 -> ONLY workspace memory + query go to Bailian; global/session private texts NEVER sent!
    await remote.remember(agent, '项目核心网关层采用 Envoy', 'ai_background', 'workspace', undefined, sig)
    const searchRes3 = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('search-partial-cloud'),
      arguments: { query: '青松 反向代理' },
      agent,
      signal: sig,
    })
    expect(searchRes3.isError).toBe(false)
    expect(fetchCalls.length).toBeGreaterThan(0)
    expect(fetchCalls.every(call => call.url === BAILIAN_BEIJING_EMBEDDINGS_URL && call.redirect === 'error')).toBe(true)
    const allSentTexts = fetchCalls.flatMap(call => call.inputs)
    expect(allSentTexts).toContain('项目核心网关层采用 Envoy')
    expect(allSentTexts).not.toContain('私人银行卡备注习惯是青松')
    expect(allSentTexts).not.toContain('仅当前对话备注暗号白桦')

    const out3 = searchRes3.value as { mode: string; records: Array<{ text: string }> }
    expect(out3.mode).toBe('hybrid-partial')
    // Both unauthorized local lexical hit ('青松') and cloud semantic hit ('网关') are preserved!
    expect(out3.records.map(r => r.text)).toContain('私人银行卡备注习惯是青松')
    expect(out3.records.map(r => r.text)).toContain('项目核心网关层采用 Envoy')

    // 4. Unregistering ws-auth-1 from workspaceRegistry immediately blocks Bailian requests (0 new network calls!)
    fetchCalls.length = 0
    registeredWorkspaces.clear()
    const searchAfterUnregister = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('search-unregistered-ws'),
      arguments: { query: '反向代理' },
      agent,
      signal: sig,
    })
    expect((searchAfterUnregister.value as { mode: string }).mode).toBe('keyword')
    expect(fetchCalls).toEqual([])

    // 5. Invalid config fails loud via validateMemoryEmbeddingOptions;
    // hot-switching back to lexical updates overview immediately without restarting fiber
    expect(() => {
      memory.validateMemoryEmbeddingOptions(memory.Config({
        embeddingMode: 'local',
        localEmbedding: { endpoint: 'https://evil.example.com/v1', model: 'bad' },
      } as never))
    }).toThrow(/环回/)

    liveMode = 'lexical'
    ctx.emit('loader/volatile-update', [['embeddingMode']])
    const overview = await remote.overview(agent, 0, 0, 0, 0, sig)
    expect(overview.embeddingMode).toBe('lexical')
    expect(overview.recallMode).toBe('keyword')
  })

  it('aligns candidate scopes 1-to-1 across multi-batch >10 duplicate texts and never confuses query===candidate text', async () => {
    const root = await createTempDir()
    vi.stubEnv('DSH_HOME', root)
    vi.stubEnv('DASHSCOPE_API_KEY', 'synthetic-bailian-key')

    const fetchBatches: string[][] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { input: string | string[] }
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      fetchBatches.push([...inputs])
      return new Response(JSON.stringify({
        data: inputs.map((text, index) => ({
          index,
          embedding: text.includes('重复共享事实') ? [1, 0] : [0.2, 0.8],
        })),
      }), { status: 200 })
    }))

    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })),
    }))

    const ws1 = WorkspaceId('ws-multi-1')
    const rootSid = SessionId('root-multi-batch')
    const registeredWorkspaces = new Map<WorkspaceId, { id: WorkspaceId; sessionIds: SessionId[] }>([
      [ws1, { id: ws1, sessionIds: [rootSid] }],
    ])
    ctx.provide('workspaceRegistry')
    ctx.set('workspaceRegistry', {
      list: () => [...registeredWorkspaces.values()],
      get: (id: WorkspaceId) => registeredWorkspaces.get(id),
    } as never)

    let allowGlobal = true
    await memory.apply(ctx, {
      embeddingMode: { get: () => 'bailian' } as never,
      bailianEmbedding: {
        get: () => ({
          region: 'beijing',
          model: 'text-embedding-v4',
          authorizeGlobal: allowGlobal,
          authorizeSession: false,
          workspaceIds: [ws1],
        }),
      } as never,
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(rootSid, { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const uiRemote = ctx.get('avenloMemoryUi')!

    // Seed 11 memories (> BAILIAN_V4_BATCH_LIMIT=10) mixing global & workspace scopes with duplicate strings.
    await uiRemote.remember(rootAgent, '重复共享事实', 'user_fact', 'global', undefined, sig)
    await uiRemote.remember(rootAgent, '重复共享事实', 'ai_background', 'workspace', undefined, sig)
    for (let i = 0; i < 9; i += 1) {
      await uiRemote.remember(rootAgent, `独特候选条款${i}`, 'ai_background', 'workspace', undefined, sig)
    }

    const res = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('multi-batch-collision'),
      arguments: { query: '重复共享事实' },
      agent: rootAgent,
      signal: sig,
    })
    expect(res.isError).toBe(false)
    // 11 candidates split as 10 + 1 sub-batches, plus 1 query batch ['重复共享事实'].
    expect(fetchBatches.map(b => b.length)).toEqual([10, 1, 1])
    expect((res.value as { mode: string }).mode).toBe('hybrid')

    // Even when query matches a candidate text verbatim and global auth closes,
    // meta.purpose='query' still embeds the query using the remaining authorized workspace scope.
    fetchBatches.length = 0
    allowGlobal = false
    ctx.emit('loader/volatile-update', [['bailianEmbedding']])
    const res2 = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('query-match-cached'),
      arguments: { query: '独特候选条款0' },
      agent: rootAgent,
      signal: sig,
    })
    expect(res2.isError).toBe(false)
    expect(fetchBatches).toEqual([['独特候选条款0']])
  })
})

describe('Wave 1 Cross-Track Contracts A & B: Dual memory events and verified Omni ASR confirmation', () => {
  it('emits avenlo/memory-updated only on pure remember, approve, owner add/scope, and preference changes, never on writeRecent, while keeping avenlo/memory-changed intact', async () => {
    const root = await createTempDir()
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({ id: q.id, selected: ['批准'] })),
    }))

    const changedEvents: string[] = []
    const updatedEvents: string[] = []
    ctx.on('avenlo/memory-changed', (detail) => { changedEvents.push(detail.kind) })
    ctx.on('avenlo/memory-updated', (detail) => { updatedEvents.push(detail.kind) })

    await ctx.plugin(memory)
    const adapter = new ToolDriverAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('events-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const ownerCtx = ctx.extend({
      invocation: {
        request: { namespace: 'avenloMemory', method: 'prepareOwner', args: {} },
        service: 'avenloMemoryUi',
        peer: { id: 'owner-peer' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      },
    })
    const remote = ownerCtx.avenloMemoryUi

    // 1. Pure remember -> updated=['remember'], changed=[]
    const r1 = await remote.remember(agent, '常喝武夷岩茶', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in r1 || r1.record === undefined) throw new Error('expected active record')
    expect(updatedEvents).toEqual(['remember'])
    expect(changedEvents).toEqual([])

    // 2. Duplicate remember -> neither fires
    await remote.remember(agent, '常喝武夷岩茶', 'user_fact', 'global', undefined, sig)
    expect(updatedEvents).toEqual(['remember'])
    expect(changedEvents).toEqual([])

    // 3. Preference change -> updated=['remember', 'preference'], changed=[]
    await remote.setSessionPreference(agent, r1.record.id, { pinned: true, importance: 80 }, null, sig)
    expect(updatedEvents).toEqual(['remember', 'preference'])
    expect(changedEvents).toEqual([])

    // 4. Cautious draft + review approve -> draft emits nothing, review approve emits 'approve'
    await remote.setCautious(agent, true, sig)
    const draftRes = await remote.remember(agent, '周末练习古典吉他', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in draftRes || draftRes.draft === undefined) throw new Error('expected draft')
    expect(updatedEvents).toEqual(['remember', 'preference'])
    await remote.review(agent, [draftRes.draft.id], sig)
    expect(updatedEvents).toEqual(['remember', 'preference', 'approve'])
    expect(changedEvents).toEqual([])
    await remote.setCautious(agent, false, sig)

    // 5. Owner commitOwner manual remember + changeScope
    const planAdd = await remote.prepareOwner(
      { kind: 'remember', category: 'user_fact', text: '手动新增的全局习惯', scope: { kind: 'global' } },
      sig,
    )
    const committedAdd = await ownerCtx.avenloMemoryUi.commitOwner(planAdd.id, sig)
    expect(updatedEvents).toEqual(['remember', 'preference', 'approve', 'remember'])
    expect(changedEvents).toEqual([])

    const planScope = await ownerCtx.avenloMemoryUi.prepareOwner(
      {
        kind: 'changeScope',
        id: committedAdd.write!.record!.id,
        scope: { kind: 'session', sessionId: agent.session.id },
      },
      sig,
    )
    await ownerCtx.avenloMemoryUi.commitOwner(planScope.id, sig)
    expect(updatedEvents).toEqual(['remember', 'preference', 'approve', 'remember', 'remember'])
    expect(changedEvents).toEqual(['correct'])

    // 6. writeRecent MUST NEVER emit either event!
    updatedEvents.length = 0
    changedEvents.length = 0
    const directStore = await MemoryStore.open(
      join(root, 'avenlo', 'memory'),
      {},
      undefined,
      (d) => { changedEvents.push(d.kind) },
      (d) => { updatedEvents.push(d.kind) },
    )
    cleanup.push(() => { directStore.close() })
    await writeRecent(directStore.recentWriter(), {
      text: '刚讨论完古典吉他曲目',
      source: { sessionId: agent.session.id, seqs: [1], detail: '近期备注', nature: 'reported' },
      sharing: 'session',
    })
    expect(updatedEvents).toEqual([])
    expect(changedEvents).toEqual([])
  })

  it('verifies avenlo-voice messages through avenloVoicePresence.verifiedAsrTextForMessage into userQuestions while rejecting unverified voice handoffs', async () => {
    const root = await createTempDir()
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)

    let selectedChoice = '取消'
    let questionCount = 0
    ctx.on('user-questions/request', async (request) => {
      questionCount += 1
      return {
        answers: request.questions.map(q => ({ id: q.id, selected: [selectedChoice] })),
      }
    })

    const verifiedMap = new Map<string, string>()
    ctx.provide('avenloVoicePresence', {
      hasActiveCall: () => true,
      activeCallCount: () => 1,
      verifiedAsrTextForMessage: (sessionId, messageId) => verifiedMap.get(`${sessionId}:${messageId}`),
    })

    await ctx.plugin(memory)
    const adapter = new ToolDriverAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('voice-asr-root'), { provider: 'mock', model: 'mock' })

    // 1. Unverified avenlo-voice handoff (verifiedAsrTextForMessage -> undefined) MUST fail with isError: true
    adapter.nextCall = {
      name: 'avenlo_memory_remember',
      args: { category: 'user_fact', text: '我喜欢茉莉花茶', detail: '语音委托', nature: 'reported' },
    }
    const unverifiedMsg = createUserMessage({
      content: [{ type: 'text', text: '[voice handoff] 请记住我喜欢茉莉花茶' }],
      source: { kind: 'avenlo-voice' },
    })
    agent.followup(unverifiedMsg)
    await agent.whenIdle()

    // Verify static tool descriptions and negative guardrails passed to the LLM
    const searchSchema = adapter.lastTools.find(t => t.name === 'avenlo_memory_search')
    const rememberSchema = adapter.lastTools.find(t => t.name === 'avenlo_memory_remember')
    const correctSchema = adapter.lastTools.find(t => t.name === 'avenlo_memory_correct')
    expect(searchSchema?.description).toContain('还记得')
    expect(searchSchema?.description).toContain('<recent_memory>')
    expect(searchSchema?.description).not.toContain('未配置嵌入服务')
    expect(rememberSchema?.description).toContain('一次性任务指令')
    expect(rememberSchema?.description).toContain('例：{"category":"user_fact"')
    expect(correctSchema?.description).toContain('avenlo_memory_search')
    expect(correctSchema?.description).toContain('例：{"category":"user_fact"')
    expect(correctSchema?.description).toContain('"replaces"')

    const firstResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(firstResult?.isError).toBe(true)
    expect(questionCount).toBe(0)

    // 2. Verified ASR text registered on avenloVoicePresence -> treated as direct: false candidate entering userQuestions!
    const verifiedMsg = createUserMessage({
      content: [{ type: 'text', text: '[voice handoff summary wrapper]' }],
      source: { kind: 'avenlo-voice' },
    })
    verifiedMap.set(`${agent.session.id}:${verifiedMsg.id}`, '请记住我喜欢茉莉花茶')

    // First attempt: user clicks '取消' -> cancelled cleanly without saving
    selectedChoice = '取消'
    adapter.nextCall = {
      name: 'avenlo_memory_remember',
      args: { category: 'user_fact', text: '我喜欢茉莉花茶', detail: '已核实语音原话', nature: 'reported' },
    }
    agent.followup(verifiedMsg)
    await agent.whenIdle()
    const cancelledResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(cancelledResult?.isError).not.toBe(true)
    expect(questionCount).toBe(1)
    expect(JSON.stringify(cancelledResult)).toMatch(/cancelled[^a-z]+true/u)

    // Second attempt: user clicks '保存记忆' -> saved into store!
    const verifiedMsg2 = createUserMessage({
      content: [{ type: 'text', text: '[voice handoff summary wrapper 2]' }],
      source: { kind: 'avenlo-voice' },
    })
    verifiedMap.set(`${agent.session.id}:${verifiedMsg2.id}`, '请记住我喜欢茉莉花茶')
    const secondExpectedSeq = () =>
      agent.session.snapshotEvents().findLast(e => e.type === 'user/message')?.seq
    selectedChoice = '保存记忆'
    const origStream = adapter.stream.bind(adapter)
    vi.spyOn(adapter, 'stream').mockImplementationOnce(async function* (req) {
      adapter.nextCall = {
        name: 'avenlo_memory_remember',
        args: {
          category: 'user_fact',
          text: '我喜欢茉莉花茶',
          detail: '已核实语音原话',
          nature: 'reported',
          source_seq: secondExpectedSeq(),
        },
      }
      yield* origStream(req)
    })
    agent.followup(verifiedMsg2)
    await agent.whenIdle()
    const approvedResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(approvedResult?.isError).not.toBe(true)
    expect(questionCount).toBe(2)

    const reopened = await MemoryStore.open(join(root, 'avenlo', 'memory'))
    cleanup.push(() => { reopened.close() })
    expect(reopened.listApproved({ sessionId: agent.session.id }).map(r => r.text)).toContain('我喜欢茉莉花茶')
  })

  it('verifies avenlo-pet messages via avenloPetPresence for direct owner writes and rejects unverified pet messages', async () => {
    const root = await createTempDir()
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)

    let questionCount = 0
    ctx.on('user-questions/request', async (request) => {
      questionCount += 1
      return {
        answers: request.questions.map(q => ({ id: q.id, selected: ['取消'] })),
      }
    })

    const verifiedPetMap = new Map<string, string>()
    ctx.provide('avenloPetPresence', {
      verifiedPetTextForMessage: (sessionId, messageId) => verifiedPetMap.get(`${sessionId}:${messageId}`),
      isVerifiedPetMessage: (sessionId, messageId) => verifiedPetMap.has(`${sessionId}:${messageId}`),
    })

    await ctx.plugin(memory)
    const adapter = new ToolDriverAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('pet-presence-root'), { provider: 'mock', model: 'mock' })

    // 1. Unverified avenlo-pet message MUST fail without opening userQuestions.
    adapter.nextCall = {
      name: 'avenlo_memory_remember',
      args: { category: 'user_fact', text: '我喜欢乌龙茶', detail: '未核验桌宠输入', nature: 'reported' },
    }
    const unverifiedPetMsg = createUserMessage({
      content: [{ type: 'text', text: '我喜欢乌龙茶' }],
      source: { kind: 'avenlo-pet', sessionId: agent.session.id, requestId: 'pet-unverified' } as never,
    })
    agent.followup(unverifiedPetMsg)
    await agent.whenIdle()
    const unverifiedResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(unverifiedResult?.isError).toBe(true)
    expect(questionCount).toBe(0)

    // 2. Verified avenlo-pet message writes directly as owner input without userQuestions.
    const verifiedPetMsg = createUserMessage({
      content: [{ type: 'text', text: '[wrapper]' }],
      source: { kind: 'avenlo-pet', sessionId: agent.session.id, requestId: 'pet-verified' } as never,
    })
    verifiedPetMap.set(`${agent.session.id}:${verifiedPetMsg.id}`, '我喜欢乌龙茶')
    adapter.nextCall = {
      name: 'avenlo_memory_remember',
      args: { category: 'user_fact', text: '我喜欢乌龙茶', detail: '已核验桌宠原话', nature: 'reported' },
    }
    agent.followup(verifiedPetMsg)
    await agent.whenIdle()
    const verifiedResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(verifiedResult?.isError).not.toBe(true)
    expect(questionCount).toBe(0)

    const reopened = await MemoryStore.open(join(root, 'avenlo', 'memory'))
    cleanup.push(() => { reopened.close() })
    expect(reopened.listApproved({ sessionId: agent.session.id }).map(r => r.text)).toContain('我喜欢乌龙茶')
  })
})
