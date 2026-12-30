import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import { createMemoryEmbeddingResolver } from '../src/embedding.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import { resolveMemoryConflict } from '../src/memory-governance.ts'
import { planConsolidationCandidateGate } from '../src/memory-governance-ops.ts'
import { matchProspectiveTriggers, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { memoryId } from '../src/durable.ts'
import { computeRecordRevisionHash } from '../src/internal-helpers.ts'
import { rerankRecallCandidates } from '../src/llm-index.ts'
import { consolidateCues } from '../src/remote.ts'
import { executeSingleTool, getOwnerMemoryUi, spyEphemeralLlm } from './memory-test-helpers.ts'
import { CueBuffer } from '../src/cues.ts'
import { MemoryStore } from '../src/store.ts'
import { formatHistoricalEpisodesBlock, MemoryV3Companion } from '../src/v3-companion.ts'
import type { MemoryRecord } from '../src/types.ts'

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

async function makeTempDir(prefix = 'avenlo-nine-bugs-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo'))
    closeEpisodicTimelineDb(dir)
    closeEpisodicTimelineDb(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  })
  return dir
}

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(`fact-${id}`),
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: SessionId('sess-reg'), seqs: [1], detail: '原话', nature: 'reported' },
    createdAt: '2026-10-01T00:00:00.000Z',
    lastUsedAt: '2026-10-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

describe('memory nine verified bugs regression suite', () => {
  it('[Bug 1] purges forgotten memory episodes and filters forgotten/tombstoned episodes from queryHistoricalContext', async () => {
    const dir = await makeTempDir('avenlo-bug1-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const wsId = WorkspaceId('ws-bug1')
    const view = { sessionId: SessionId('sess-bug1'), workspaceId: wsId }
    const secretText = '我以前住在杭州西湖区文三路 99 号'
    const safeText = '我以前在成都高新区做过后端开发'

    const secretRec = (await store.remember({
      category: 'user_fact',
      text: secretText,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' },
    }, view)).record!
    const safeRec = (await store.remember({
      category: 'user_fact',
      text: safeText,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [2], detail: '原话', nature: 'reported' },
    }, view)).record!

    // Before forget: episodic timeline holds and serves the historical record
    expect(store.v3.episodic.queryEpisodes({ query: '文三路' })).toHaveLength(1)
    expect(store.v3.queryHistoricalContext('我以前住在哪里？', { workspaceId: String(wsId) })
      .some(ep => ep.summary.includes('文三路'))).toBe(true)

    // Forget secretRec -> purges matching episodic events + records tombstone
    await store.forget(secretRec.id, undefined, undefined, view)
    expect(store.v3.episodic.queryEpisodes({ query: '文三路' })).toEqual([])

    const afterForget = store.v3.queryHistoricalContext('我以前住在哪里？', { workspaceId: String(wsId) })
    expect(formatHistoricalEpisodesBlock(afterForget)).not.toContain('文三路')
    expect(afterForget.some(ep => ep.memoryIds.includes(secretRec.id))).toBe(false)

    // Even if a pre-existing/stray episode references the forgotten memoryId (with different text) or tombstoned text,
    // queryHistoricalContext must filter it out both in-process and after restart.
    store.v3.episodic.appendEpisode({
      kind: 'turn',
      summary: '曾经聊起过文三路的老公寓',
      workspaceId: String(wsId),
      memoryIds: [secretRec.id],
    })
    store.v3.episodic.appendEpisode({
      kind: 'turn',
      summary: secretText,
      workspaceId: String(wsId),
    })

    const filteredInProcess = store.v3.queryHistoricalContext('我以前在文三路住过吗？', { workspaceId: String(wsId) })
    expect(formatHistoricalEpisodesBlock(filteredInProcess)).not.toContain('文三路')
    expect(filteredInProcess.some(ep => ep.memoryIds.includes(secretRec.id))).toBe(false)

    // Reopen fresh companion instance -> persisted tombstone memoryIds & digests continue filtering
    const reopenedV3 = new MemoryV3Companion(dir)
    cleanups.push(() => { reopenedV3.close() })
    const filteredAfterRestart = reopenedV3.queryHistoricalContext('我以前在文三路住过吗？', { workspaceId: String(wsId) })
    expect(formatHistoricalEpisodesBlock(filteredAfterRestart)).not.toContain('文三路')
    expect(filteredAfterRestart.some(ep => ep.memoryIds.includes(secretRec.id))).toBe(false)

    // Unforgotten memory stays queryable
    const safeHistory = reopenedV3.queryHistoricalContext('我以前在成都做过什么？', { workspaceId: String(wsId) })
    expect(safeHistory.some(ep => ep.memoryIds.includes(safeRec.id))).toBe(true)
  })

  it('[Bug 2] applies root session mute policy to subagent workspace snapshot', async () => {
    const home = await makeTempDir('avenlo-bug2-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    const wsId = WorkspaceId('ws-bug2')
    const rootSessionId = SessionId('root-bug2')
    ctx.provide('workspaceRegistry' as never, {
      list: () => [{ id: wsId, sessionIds: [rootSessionId] }],
      get: (id: WorkspaceId) => id === wsId ? { id: wsId, sessionIds: [rootSessionId] } : undefined,
    } as never)
    await ctx.plugin(memoryPlugin)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    const wsSaved = await ui.remember(rootAgent, '本项目强制使用 pnpm 管理依赖', 'user_fact', 'workspace', undefined, sig)
    if ('cancelled' in wsSaved || wsSaved.record === undefined) throw new Error('expected ws record')
    const wsConvention = await ui.moveOrPromote(rootAgent, wsSaved.record.id, { domain: 'project', kind: 'convention' }, sig)
    const globalSaved = await ui.remember(rootAgent, '回复时先给结论不要废话', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in globalSaved || globalSaved.record === undefined) throw new Error('expected global record')
    await ui.moveOrPromote(rootAgent, globalSaved.record.id, { kind: 'feedback' }, sig)

    const runFreshSubagent = async (subId: string): Promise<string> => {
      const beforeCount = adapter.requests.length
      const subHandle = await ctx.agents.create({
        sessionId: SessionId(subId),
        meta: { parentSession: rootAgent.session.id, origin: 'subagent' },
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      cleanups.push(() => subHandle.dispose())
      subHandle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: '检查一下工程配置' }],
        source: { kind: 'user', rpcId: `sub-${subId}` },
      }))
      await subHandle.agent.whenIdle()
      expect(adapter.requests.length).toBeGreaterThan(beforeCount)
      return JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    }

    // 0) Baseline: subagent receives both workspace convention and global feedback
    const fullPayload = await runFreshSubagent('sub-full')
    expect(fullPayload).toContain('<workspace_memory_readonly')
    expect(fullPayload).toContain('pnpm')
    expect(fullPayload).toContain('先给结论')

    // 1) Muted workspace record: muted record is excluded while global feedback stays visible
    await ui.muteRecordForSession(rootAgent, wsConvention.id, sig)
    const mutedPayload = await runFreshSubagent('sub-muted')
    expect(mutedPayload).not.toContain('pnpm')
    expect(mutedPayload).toContain('先给结论')
  })

  it('[Bug 3] stages collaboration tool calls and skips recording cues when tool/result or ptc-dispatch fails', async () => {
    const home = await makeTempDir('avenlo-bug3-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    ctx.llm.registerAdapter(['mock'], new RecordingAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-bug3'), { provider: 'mock', model: 'mock' })

    // 1) Failed standard tool/call -> must NOT record cue
    const failCallId = ToolCallId('tc-fail-1')
    agent.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: failCallId,
      name: 'avenlo_graph_upsert',
      arguments: JSON.stringify({ title: '失败的红黑树知识图' }),
    })
    agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: failCallId,
        content: [{ type: 'text', text: 'permission denied' }],
        isError: true,
      }),
    }, { surfaceOp: 'append' })

    // 2) Failed PTC dispatch -> must NOT record cue
    const failSubId = ToolCallId('ptc-fail-1')
    const parentId = ToolCallId('ptc-parent-1')
    agent.session.append('tool/ptc-dispatch-start', {
      rootCallId: parentId,
      parentCallId: parentId,
      subCallId: failSubId,
      name: 'avenlo_explain_run',
      arguments: { title: '失败的交互实验台' },
    })
    agent.session.append('tool/ptc-dispatch', {
      rootCallId: parentId,
      parentCallId: parentId,
      subCallId: failSubId,
      name: 'avenlo_explain_run',
      arguments: { title: '失败的交互实验台' },
      content: [{ type: 'text', text: 'execution failed' }],
      isError: true,
      error: { name: 'Error', code: 'EXEC_FAILED', reason: 'execution failed' },
    })

    // 3) Successful standard tool/call -> MUST record cue using tool/call seq
    const okCallId = ToolCallId('tc-ok-1')
    const okCallEv = agent.session.append('tool/call', {
      turn: 1,
      step: 2,
      callId: okCallId,
      name: 'avenlo_graph_upsert',
      arguments: JSON.stringify({ title: '成功的图谱协作' }),
    })
    // Before tool/result arrives, cue must NOT have been eagerly recorded yet
    const avenloDir = join(home, 'avenlo')
    await new Promise(r => setTimeout(r, 30))
    const cueBefore = await CueBuffer.open(avenloDir)
    expect(cueBefore.allCues()).toHaveLength(0)
    cueBefore.close()

    agent.session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({
        callId: okCallId,
        content: [{ type: 'text', text: '{"ok":true}' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })

    // 4) Successful PTC dispatch -> MUST record cue
    const okSubId = ToolCallId('ptc-ok-1')
    const okPtcStart = agent.session.append('tool/ptc-dispatch-start', {
      rootCallId: parentId,
      parentCallId: parentId,
      subCallId: okSubId,
      name: 'avenlo_explain_run',
      arguments: { title: '成功的交互实验台' },
    })
    agent.session.append('tool/ptc-dispatch', {
      rootCallId: parentId,
      parentCallId: parentId,
      subCallId: okSubId,
      name: 'avenlo_explain_run',
      arguments: { title: '成功的交互实验台' },
      content: [{ type: 'text', text: '{"ok":true}' }],
      isError: false,
    })

    let persistedCues: readonly { readonly seq: number; readonly snippet: string }[] = []
    await vi.waitFor(async () => {
      const probe = await CueBuffer.open(avenloDir)
      try {
        persistedCues = probe.allCues()
      } finally {
        probe.close()
      }
      expect(persistedCues).toHaveLength(2)
    }, { timeout: 3000 })

    expect(persistedCues.map(c => c.seq)).toEqual([okCallEv.seq, okPtcStart.seq])
    expect(persistedCues.some(c => c.snippet.includes('成功的图谱协作'))).toBe(true)
    expect(persistedCues.some(c => c.snippet.includes('成功的交互实验台'))).toBe(true)
    expect(persistedCues.some(c => c.snippet.includes('失败的'))).toBe(false)
  })

  it('[Bug 4] exposes Bailian region on ResolvedMemoryEmbedding and routes rerank URL to Singapore vs Beijing', async () => {
    const sgResolver = createMemoryEmbeddingResolver(
      {
        embeddingMode: 'bailian',
        bailianEmbedding: {
          region: 'singapore',
          model: 'text-embedding-v4',
          authorizeGlobal: true,
          authorizeSession: false,
          workspaceIds: [],
        },
      },
      { isWorkspaceRegistered: () => false, readBailianKey: async () => 'sk-test-bailian' },
    )
    const resolvedSg = sgResolver()
    expect(resolvedSg.mode).toBe('bailian')
    if (resolvedSg.mode !== 'bailian') throw new Error('expected bailian mode')
    expect(resolvedSg.region).toBe('singapore')

    const bjResolver = createMemoryEmbeddingResolver(
      {
        embeddingMode: 'bailian',
        bailianEmbedding: {
          region: 'beijing',
          model: 'text-embedding-v4',
          authorizeGlobal: true,
          authorizeSession: false,
          workspaceIds: [],
        },
      },
      { isWorkspaceRegistered: () => false, readBailianKey: async () => 'sk-test-bailian' },
    )
    const resolvedBj = bjResolver()
    expect(resolvedBj.mode).toBe('bailian')
    if (resolvedBj.mode !== 'bailian') throw new Error('expected bailian mode')
    expect(resolvedBj.region).toBe('beijing')

    const fetchedUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      fetchedUrls.push(String(input))
      return new Response(JSON.stringify({
        output: { results: [{ index: 1, relevance_score: 0.96 }, { index: 0, relevance_score: 0.4 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))

    const candidates = [
      makeRecord('r-1', '平时喜欢喝美式咖啡'),
      makeRecord('r-2', '线上部署统一采用新加坡区域节点'),
    ]
    const fakeCtx = new Context()
    const sgRerank = await rerankRecallCandidates({
      ctx: fakeCtx,
      query: '部署区域',
      records: candidates,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      rerankModel: 'qwen3-rerank',
      bailianRegion: 'singapore',
      readBailianKey: async () => 'sk-test-sg',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(sgRerank.rerankedBy).toBe('bailian-rerank')
    expect(sgRerank.records.map(r => r.id)).toEqual([memoryId('r-2'), memoryId('r-1')])
    expect(fetchedUrls[0]).toBe('https://dashscope-intl.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')

    const bjRerank = await rerankRecallCandidates({
      ctx: fakeCtx,
      query: '部署区域',
      records: candidates,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      rerankModel: 'qwen3-rerank',
      bailianRegion: 'beijing',
      readBailianKey: async () => 'sk-test-bj',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(bjRerank.rerankedBy).toBe('bailian-rerank')
    expect(fetchedUrls[1]).toBe('https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')

    const defaultBailianRerank = await rerankRecallCandidates({
      ctx: fakeCtx,
      query: '部署区域',
      records: candidates,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      bailianRegion: 'beijing',
      readBailianKey: async () => 'sk-test-bj',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(defaultBailianRerank.rerankedBy).toBe('bailian-rerank')
    expect(fetchedUrls[2]).toBe('https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')

    const nonBailianRerank = await rerankRecallCandidates({
      ctx: fakeCtx,
      query: '部署区域',
      records: candidates,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      bailianRegion: 'beijing',
      readBailianKey: async () => 'sk-test-bj',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(nonBailianRerank.rerankedBy).toBe('none')
    expect(fetchedUrls).toHaveLength(3)

    // End-to-end avenlo_memory_search tool with Bailian Singapore config forwards bailianRegion -> dashscope-intl
    const home = await makeTempDir('avenlo-bug4-tool-')
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-test-singapore-tool')
    const toolUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      toolUrls.push(url)
      if (url.includes('/embeddings')) {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as { input: string | string[] }
        const items = Array.isArray(body.input) ? body.input : [body.input]
        return new Response(JSON.stringify({
          data: items.map((_t, index) => ({ index, embedding: [1, 0] })),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        output: { results: [{ index: 0, relevance_score: 0.99 }, { index: 1, relevance_score: 0.8 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin, {
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      bailianEmbedding: {
        region: 'singapore',
        model: 'text-embedding-v4',
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    })
    ctx.llm.registerAdapter(['mock'], new RecordingAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-bug4-tool'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal
    for (let i = 1; i <= 5; i += 1) {
      await ui.remember(agent, `部署区域配置项 ${String(i)}：节点健康检查间隔`, 'user_fact', 'global', undefined, sig)
    }
    const searchRes = await executeSingleTool(ctx, {
      name: 'avenlo_memory_search',
      callId: ToolCallId('bug4-sg-search'),
      arguments: { query: '部署区域配置项', limit: 3 },
      agent,
      signal: sig,
    })
    expect(searchRes.isError).toBe(false)
    expect(toolUrls).toContain('https://dashscope-intl.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')
    expect(toolUrls.some(url => url.startsWith('https://dashscope.aliyuncs.com/'))).toBe(false)
  })

  it('[Bug 5] blocks lower-trust T2_CONSOLIDATED from auto-superseding T1_CONFIRMED preferences via temporalCue', async () => {
    const confirmedPref = makeRecord('pref-t1', '仓库默认使用 npm 管理依赖', {
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T1_CONFIRMED',
    })
    const autoConsolidated = makeRecord('cand-t2', '现在从 npm 迁移到 pnpm 管理依赖', {
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: '2026-10-05T00:00:00.000Z',
    })

    const arb = resolveMemoryConflict(autoConsolidated, confirmedPref)
    expect(arb.level).toBe(2)
    expect(arb.decision).toBe('authority_override')
    expect(arb.evolutionPrimitive).toBeUndefined()

    // Same-tier T2_CONSOLIDATED vs T2_CONSOLIDATED with temporalCue STILL auto-evolves
    const consolidatedExisting = makeRecord('pref-t2', '仓库默认使用 npm 管理依赖', {
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T2_CONSOLIDATED',
    })
    const sameTierArb = resolveMemoryConflict(autoConsolidated, consolidatedExisting)
    expect(sameTierArb.level).toBe(1)
    expect(sameTierArb.decision).toBe('auto_supersede_evolve')

    // Gate plan routes T2 vs T1 temporal cue to conflict draft instead of auto-commit
    const plan = planConsolidationCandidateGate({
      candidateText: '现在改用 pnpm 作为包管理器',
      category: 'user_fact',
      scope: { kind: 'global' },
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [confirmedPref],
    })
    expect(plan.action).toBe('stage_draft')
    expect(plan.overrideDraftReason).toBe('conflict')
    expect(plan.replacesId).toBeUndefined()
    expect(plan.conflictPeerIds).toEqual([confirmedPref.id])
  })

  it('[Bug 6] drops forgotten or stale-revision entries in applyModelIndexEntries before SQLite and cache writes', async () => {
    const dir = await makeTempDir('avenlo-bug6-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const view = { sessionId: SessionId('sess-bug6') }
    const keptRec = (await store.remember({
      category: 'user_fact',
      text: '数据库连接池超时阈值设置为 15 秒',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' },
    }, view)).record!
    const forgottenRec = (await store.remember({
      category: 'user_fact',
      text: '测试环境 Redis 端口为 6380',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: '原话', nature: 'reported' },
    }, view)).record!

    const keptHash = computeRecordRevisionHash(keptRec)
    const forgottenHash = computeRecordRevisionHash(forgottenRec)

    // Concurrently forget forgottenRec while async LLM indexing is in flight
    await store.forget(forgottenRec.id, undefined, undefined, view)

    const nowIso = new Date().toISOString()
    store.applyModelIndexEntries([
      {
        id: forgottenRec.id,
        revisionHash: forgottenHash,
        domain: 'project',
        kind: 'convention',
        summary: 'Redis 端口',
        aliases: ['zombie_redis_alias_999'],
        tags: ['redis'],
        enrichedBy: 'llm',
        updatedAt: nowIso,
      },
      {
        id: keptRec.id,
        revisionHash: keptHash,
        domain: 'project',
        kind: 'convention',
        summary: '连接池超时',
        aliases: ['live_pool_timeout_alias'],
        tags: ['db'],
        enrichedBy: 'llm',
        updatedAt: nowIso,
      },
    ])

    const persistedMap = store.getRuntimeDb().loadModelIndexMap()
    expect(persistedMap.has(forgottenRec.id)).toBe(false)
    expect(persistedMap.has(keptRec.id)).toBe(true)
    expect(store.search('zombie_redis_alias_999', undefined, 5, view).some(r => r.id === forgottenRec.id)).toBe(false)
    expect(store.renderRelevantContext(view.sessionId, new Set(), 'zombie_redis_alias_999', view)).toBe('')
    expect(store.search('live_pool_timeout_alias', undefined, 5, view).map(r => r.id)).toEqual([keptRec.id])

    // Stale 24-hex SHA-256 revisionHash for an active record must NOT overwrite the live index entry
    store.applyModelIndexEntries([{
      id: keptRec.id,
      revisionHash: '0'.repeat(24),
      domain: 'project',
      kind: 'convention',
      summary: 'stale summary',
      aliases: ['stale_rev_alias_should_not_land'],
      tags: ['stale'],
      enrichedBy: 'llm',
      updatedAt: nowIso,
    }])
    expect(store.getRuntimeDb().loadModelIndexMap().get(keptRec.id)?.aliases).toEqual(['live_pool_timeout_alias'])
    expect(store.renderRelevantContext(view.sessionId, new Set(), 'stale_rev_alias_should_not_land', view)).toBe('')
  })

  it('[Bug 7] prevents auto-consolidation candidates from citing event sequences outside the current prompt batch', async () => {
    const root = await makeTempDir('avenlo-bug7-')
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    const rootSessionId = SessionId('root-bug7')
    ctx.llm.registerAdapter(['mock'], new RecordingAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })
    const store = await MemoryStore.open(join(root, 'avenlo'), {}, sid => ({ sessionId: sid }))
    cleanups.push(() => { store.close() })

    // Append one uncued message + 26 cued messages so promptEntries contains ONLY the last 24 (userSeqs[2..25])
    const uncuedEv = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时喜欢喝手冲瑰夏咖啡' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const cuedSeqs: number[] = []
    for (let i = 1; i <= 26; i += 1) {
      const text = `我平时习惯使用效率工具编号 ${String(i)} 处理文档`
      const ev = agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      cuedSeqs.push(ev.seq)
      await store.recordUserCue(rootSessionId, ev.seq, text)
    }
    await store.idle()

    const events = agent.session.snapshotEvents()
    spyEphemeralLlm(ctx).mockResolvedValueOnce(
      JSON.stringify([
        { category: 'user_fact', text: '平时喜欢喝手冲瑰夏咖啡', seqs: [uncuedEv.seq], scope: 'global' },
        { category: 'user_fact', text: '平时习惯使用效率工具编号 1 处理文档', seqs: [cuedSeqs[0]!], scope: 'global' },
        { category: 'user_fact', text: '平时习惯使用效率工具编号 26 处理文档', seqs: [cuedSeqs[25]!], scope: 'global' },
      ]),
    )

    const result = await consolidateCues({
      ctx,
      store,
      sessionId: rootSessionId,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({ events, [Symbol.dispose]() {} }),
    })

    expect(result.committed.map(c => c.text)).toEqual(['平时习惯使用效率工具编号 26 处理文档'])
    expect(result.drafts).toEqual([])
    const activeTexts = store.listApproved({ sessionId: rootSessionId }).map(r => r.text)
    expect(activeTexts).not.toContain('平时喜欢喝手冲瑰夏咖啡')
    expect(activeTexts.some(t => t.includes('编号 1 '))).toBe(false)
    expect(activeTexts.some(t => t.includes('编号 26 '))).toBe(true)
  })

  it('[Bug 8] filters by domain and topic before candidate truncation in recallDetailed and avenlo_memory_search', async () => {
    const dir = await makeTempDir('avenlo-bug8-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const sessionId = SessionId('sess-bug8')
    const view = { sessionId }
    const sig = new AbortController().signal

    // Seed 24 high-ranking daily memories strongly matching "部署规范" (exceeding top-20 cap)
    for (let i = 1; i <= 24; i += 1) {
      const rec = (await store.remember({
        category: 'user_fact',
        text: `部署规范 部署规范 日常备忘条目 ${String(i)}`,
        domain: 'daily',
        kind: 'life',
        topic: '日常安排',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [i], detail: '原话', nature: 'reported' },
      }, view)).record!
      await store.setOwnerPreference(rec.id, { pinned: true, importance: 90 }, null, sig)
    }

    // Seed 1 project memory in topic "ci-cd" with weaker lexical score & unpinned
    const targetRec = (await store.remember({
      category: 'user_fact',
      text: '流水线发布前须核对部署规范清单',
      domain: 'project',
      kind: 'convention',
      topic: 'ci-cd',
      scope: { kind: 'global' },
      source: { sessionId, seqs: [99], detail: '原话', nature: 'reported' },
    }, view)).record!

    // Unfiltered top-5 is dominated by daily pinned items (targetRec is buried past #20)
    const unfiltered = await store.recallDetailed('部署规范', view, undefined, 5, sig, { readOnly: true })
    expect(unfiltered.records.some(r => r.id === targetRec.id)).toBe(false)

    // Pre-filtered recall by domain or topic MUST return targetRec cleanly without truncation loss
    const byDomain = await store.recallDetailed('部署规范', view, undefined, 5, sig, { readOnly: true, domain: 'project' })
    expect(byDomain.records.map(r => r.id)).toEqual([targetRec.id])

    const byTopic = await store.recallDetailed('部署规范', view, undefined, 5, sig, { readOnly: true, topic: 'CI-CD' })
    expect(byTopic.records.map(r => r.id)).toEqual([targetRec.id])

    // Unfiltered cache must NOT have been poisoned by subset-filtered queries
    const unfilteredAfter = await store.recallDetailed('部署规范', view, undefined, 5, sig, { readOnly: true })
    expect(unfilteredAfter.records).toHaveLength(5)
    expect(unfilteredAfter.records.every(r => r.domain === 'daily')).toBe(true)
  })

  it('[Bug 9] prevents workspace-scoped prospective reminders from firing in ungrouped sessions', async () => {
    const dir = await makeTempDir('avenlo-bug9-')
    const prospective = new ProspectiveMemoryStore(dir)

    const wsTrig = await prospective.add({
      triggerType: 'topic_mention',
      condition: '发布',
      actionPrompt: '检查 Alpha 仓库变更日志',
      cadence: 'recurring',
      cooldownMs: 0,
      workspaceId: 'ws-alpha',
    })
    const globalTrig = await prospective.add({
      triggerType: 'topic_mention',
      condition: '发布',
      actionPrompt: '确认全局发布前测试全绿',
      cadence: 'recurring',
      cooldownMs: 0,
    })

    const t0 = '2026-11-01T10:00:00.000Z'
    const tAfterCooldown = '2026-11-01T10:05:00.000Z'

    // Ungrouped session (workspaceId === undefined) MUST NOT receive ws-alpha reminder
    const ungroupedMatches = matchProspectiveTriggers(prospective.list(), { userText: '今天准备发布新版本', nowIso: t0 })
    expect(ungroupedMatches.map(m => m.trigger.id)).toEqual([globalTrig.id])

    const ungroupedFired = await prospective.matchAndMarkFired({ userText: '今天准备发布新版本', nowIso: t0 })
    expect(ungroupedFired.map(m => m.trigger.id)).toEqual([globalTrig.id])

    // Different workspace MUST NOT receive ws-alpha reminder (after global recurring cooldown)
    const otherWsMatches = matchProspectiveTriggers(prospective.list(), {
      userText: '今天准备发布新版本',
      workspaceId: 'ws-beta',
      nowIso: tAfterCooldown,
    })
    expect(otherWsMatches.map(m => m.trigger.id)).toEqual([globalTrig.id])

    // Matching workspace receives BOTH global and ws-alpha reminders
    const sameWsMatches = matchProspectiveTriggers(prospective.list(), {
      userText: '今天准备发布新版本',
      workspaceId: 'ws-alpha',
      nowIso: tAfterCooldown,
    })
    expect(sameWsMatches.map(m => m.trigger.id)).toContain(wsTrig.id)
    expect(sameWsMatches.map(m => m.trigger.id)).toContain(globalTrig.id)
  })
})
