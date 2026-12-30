import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from '../src/store.ts'
import {
  createMemoryEmbeddingResolver,
  readMemoryBailianKey,
  readRemoteEmbeddingKey,
  resolveRemoteMemoryEmbedding,
} from '../src/embedding.ts'
import { runBoundedEphemeralLlmCall } from '../src/ephemeral-llm-call.ts'
import { enrichMemoryCardsWithModel, rerankRecallCandidates } from '../src/llm-index.ts'
import { registerMemoryTools } from '../src/tools.ts'
import { MemoryHost } from '../src/approval.ts'
import type { MemoryView } from '../src/types.ts'

const tempDirs: string[] = []
const activeContexts: Context[] = []

async function makeTempDir(prefix = 'avenlo-mem-p2-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activeContexts.length > 0) {
    await activeContexts.pop()?.fiber.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('model-first indexing, vector pre-warming & remote embedding', () => {
  it('reads llm-pi-ai/aliyun-bailian credential fallback in readMemoryBailianKey while preserving priority', async () => {
    const bailianKeyId = credentialKey('llm-pi-ai', 'aliyun-bailian')
    const creds = {
      resolve: async () => undefined,
      readRecord: async (id: unknown) => (id === bailianKeyId ? { kind: 'api-key' as const, key: 'sk-llm-bailian-test' } : undefined),
    }
    expect(await readMemoryBailianKey(creds as never, {})).toBe('sk-llm-bailian-test')

    // Higher-priority DASHSCOPE_API_KEY ref wins over llm-pi-ai fallback
    const credsWithRef = {
      resolve: async () => ({ value: 'sk-ref-priority' }),
      readRecord: creds.readRecord,
    }
    expect(await readMemoryBailianKey(credsWithRef as never, {})).toBe('sk-ref-priority')
  })

  it('validates remote embedding settings, enforces 3-scope authorization, and pre-warms vectors for readOnly pre-step', async () => {
    const resolvedCfg = resolveRemoteMemoryEmbedding({
      endpoint: 'https://api.siliconflow.cn/v1',
      model: 'BAAI/bge-m3',
      apiKeyEnv: 'SILICONFLOW_API_KEY',
      authorizeGlobal: true,
    })
    expect(resolvedCfg.endpoint).toBe('https://api.siliconflow.cn/v1/embeddings')
    expect(resolvedCfg.authorizeGlobal).toBe(true)
    expect(resolvedCfg.authorizeSession).toBe(false)
    expect(await readRemoteEmbeddingKey(resolvedCfg, undefined, { SILICONFLOW_API_KEY: 'sf-key-123' })).toBe('sf-key-123')

    const dir = await makeTempDir()
    let fetchCalls: string[][] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as { input: string[] }
      fetchCalls.push(body.input)
      return new Response(JSON.stringify({
        data: body.input.map((text, index) => ({
          index,
          embedding: text.includes('网关') || text.includes('gateway') ? [1, 0, 0] : [0, 1, 0],
        })),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const resolver = createMemoryEmbeddingResolver({
      embeddingMode: 'remote',
      remoteEmbedding: {
        endpoint: 'https://api.example.com/v1',
        model: 'text-emb-test',
        apiKey: 'secret-remote-key',
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    }, {
      isWorkspaceRegistered: () => false,
      readBailianKey: async () => undefined,
      readRemoteKey: async s => s.apiKey,
    })

    const store = await MemoryStore.open(dir, {}, undefined, undefined, undefined, resolver)
    const view: MemoryView = { sessionId: SessionId('s-remote') }
    await store.remember({
      category: 'user_fact',
      text: '全局网关统一使用 mTLS 证书校验',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'g1', nature: 'reported' },
    }, view)
    await store.remember({
      category: 'user_fact',
      text: '仅本会话临时排查日志目录',
      domain: 'daily',
      kind: 'life',
      scope: { kind: 'session', sessionId: view.sessionId },
      source: { sessionId: view.sessionId, seqs: [2], detail: 's1', nature: 'reported' },
    }, view)

    // Pre-warm: ONLY authorized global record is sent to remote endpoint, session record stays strictly local!
    const warmRes = await store.warmVectorsAsync(undefined, 16)
    expect(warmRes.warmed).toBe(1)
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toEqual(['全局网关统一使用 mTLS 证书校验'])

    // Now readOnly recallDetailed ONLY embeds the 1 query string (hits pre-warmed VectorCache!)
    fetchCalls = []
    const recall = await store.recallDetailed('gateway tls', view, undefined, 5, undefined, { readOnly: true })
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toEqual(['gateway tls'])
    expect(recall.records.some(r => r.text.includes('mTLS'))).toBe(true)
    store.close()
  })

  it('unlocks DeepSeek-Only cross-lingual local BM25 recall via offline enrichMemoryCardsWithModel and supports Listwise rerank', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-model-first') }
    const rec1 = (await store.remember({
      category: 'user_fact',
      text: '后端支付接口偶发超时是因为下游连接池打满',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'p1', nature: 'reported' },
    }, view)).record!
    const rec2 = (await store.remember({
      category: 'user_fact',
      text: '前端图表组件统一用深色网格主题',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'p2', nature: 'reported' },
    }, view)).record!

    // Before model enrichment, English query "latency spike" misses Chinese-only card
    expect(store.search('latency spike', undefined, 5, view)).toHaveLength(0)

    const fakeAgent = {
      session: { id: view.sessionId },
      options: { provider: 'mock', model: 'mock' },
    } as never
    const fakeCtx = new Context()
    activeContexts.push(fakeCtx)
    fakeCtx.provide('llm' as never, {
      stream: (req: {
        system?: string
        sessionId?: string
        messages: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }>
      }) => {
        expect(req.sessionId).not.toBe(view.sessionId)
        const text = req.system?.includes('离线记忆索引构建器') === true
          ? JSON.stringify([
            {
              id: rec1.id,
              summary: '支付接口超时与连接池耗尽排查',
              aliases: ['latency spike', 'payment timeout', 'connection pool exhausted', 'sk-1234567890abcdef'],
              tags: ['payment', 'timeout'],
            },
          ])
          : '[2, 99, 1]'
        return (async function * () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    } as never)
    await fakeCtx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })

    const enriched = await enrichMemoryCardsWithModel({
      ctx: fakeCtx,
      agent: fakeAgent,
      store,
      view,
      signal: new AbortController().signal,
    })
    expect(enriched.enriched).toBe(1)

    // After offline model indexing, 0-network local BM25 immediately finds rec1 via English alias!
    const hits = store.search('latency spike', undefined, 5, view)
    expect(hits.some(r => r.id === rec1.id)).toBe(true)
    // Secret alias was stripped by refuseSecrets!
    const indexMap = store.getRuntimeDb().loadModelIndexMap()
    expect(indexMap.get(rec1.id)?.aliases.some(a => a.includes('sk-123456'))).toBe(false)

    // Rerank: lexical strategy makes 0 LLM calls
    const lexRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'lexical',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(lexRes.rerankedBy).toBe('none')
    expect(lexRes.records[0]?.id).toBe(rec1.id)

    // Rerank: model-first Listwise reorders rec2 above rec1 cleanly
    const mfRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(mfRes.rerankedBy).toBe('llm-listwise')
    expect(mfRes.records[0]?.id).toBe(rec2.id)
    expect(mfRes.records).toHaveLength(2)

    // Rerank: authorized Bailian mode defaults to gte-rerank-v2; non-Bailian modes never trigger Bailian rerank.
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      output: { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const defaultBailianRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      readBailianKey: async () => 'sk-bailian-default',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(defaultBailianRes.rerankedBy).toBe('bailian-rerank')
    const defaultBody = JSON.parse(typeof fetchSpy.mock.calls[0]?.[1]?.body === 'string' ? fetchSpy.mock.calls[0][1].body : '{}') as { model?: string }
    expect(defaultBody.model).toBe('gte-rerank-v2')

    // Non-Bailian embedding modes and unauthorized Bailian scope never call Bailian rerank.
    fetchSpy.mockClear()
    const remoteModeRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'remote',
      readBailianKey: async () => 'sk-bailian-should-not-fire',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(remoteModeRes.rerankedBy).toBe('llm-listwise')
    expect(remoteModeRes.records[0]?.id).toBe(rec2.id)

    const unauthBailianRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      readBailianKey: async () => 'sk-bailian-should-not-fire',
      isScopeAuthorized: () => false,
      signal: new AbortController().signal,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(unauthBailianRes.rerankedBy).toBe('llm-listwise')

    // SSRF guard: reject HTTP, loopback, private/metadata IPs, embedded credentials, and non-official DashScope hosts.
    for (const unsafeUrl of [
      'http://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
      'https://127.0.0.1/api/v1/services/rerank/text-rerank/text-rerank',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/rerank',
      'https://[::1]/rerank',
      'https://[fe80::1]/rerank',
      'https://user:pass@dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
      'https://evil.example.com/api/v1/services/rerank/text-rerank/text-rerank',
    ]) {
      const blocked = await rerankRecallCandidates({
        ctx: fakeCtx,
        query: 'dark chart theme',
        records: [rec1, rec2],
        limit: 2,
        recallStrategy: 'model-first',
        embeddingMode: 'bailian',
        rerankEndpoint: unsafeUrl,
        readBailianKey: async () => 'sk-bailian-ssrf-check',
        isScopeAuthorized: () => true,
        signal: new AbortController().signal,
      })
      expect(blocked.rerankedBy).toBe('none')
      expect(blocked.diagnosticReason).toBe('error')
    }
    expect(fetchSpy).not.toHaveBeenCalled()

    // Rerank: explicit rerankModel sends that exact model.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      output: { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const explicitCloudRes = await rerankRecallCandidates({
      ctx: fakeCtx,
      agent: fakeAgent,
      query: 'dark chart theme',
      records: [rec1, rec2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      rerankModel: 'custom-rerank-model',
      readBailianKey: async () => 'sk-bailian-explicit',
      isScopeAuthorized: () => true,
      signal: new AbortController().signal,
    })
    expect(explicitCloudRes.rerankedBy).toBe('bailian-rerank')
    const rawSentBody = fetchSpy.mock.calls[0]?.[1]?.body
    const sentBody = JSON.parse(typeof rawSentBody === 'string' ? rawSentBody : '{}') as { model?: string }
    expect(sentBody.model).toBe('custom-rerank-model')
    store.close()
  })

  it('never falls back to the primary model when candidates and sameProviderSiblings are empty and allowPrimaryFallback is false', async () => {
    const dir = await makeTempDir('avenlo-no-primary-fb-')
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-no-fb') }
    const r1 = (await store.remember({
      category: 'user_fact',
      text: '默认使用 pnpm 运行校验命令',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'r1', nature: 'reported' },
    }, view)).record!
    const r2 = (await store.remember({
      category: 'user_fact',
      text: '后端错误统一使用结构化错误码',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'r2', nature: 'reported' },
    }, view)).record!

    const primaryPrepare = vi.fn()
    const primaryStream = vi.fn()
    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('llm' as never, {
      isModelInCatalog: vi.fn().mockResolvedValue(false),
      prepareCall: primaryPrepare,
      stream: primaryStream,
    } as never)
    await ctx.plugin(AuxiliaryModel, {
      model: 'automatic',
      candidates: [],
      sameProviderSiblings: {},
    })

    const agent = {
      status: 'idle',
      session: { id: view.sessionId },
      inbox: { nextTurn: [], nextStep: [] },
      options: { provider: 'primary-provider', model: 'expensive-primary-model' },
    } as never

    const directRes = await runBoundedEphemeralLlmCall({
      ctx,
      agent,
      prompt: 'background task',
      maxOutputTokens: 128,
      maxResponseChars: 512,
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    })
    expect(directRes).toEqual({ status: 'unavailable' })

    const enrichRes = await enrichMemoryCardsWithModel({
      ctx,
      agent,
      store,
      view,
      signal: new AbortController().signal,
    })
    expect(enrichRes).toEqual({ enriched: 0 })

    const rerankRes = await rerankRecallCandidates({
      ctx,
      agent,
      query: '校验命令',
      records: [r1, r2],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(rerankRes.rerankedBy).toBe('none')
    expect(rerankRes.diagnosticReason).toBe('unavailable')
    expect(primaryPrepare).not.toHaveBeenCalled()
    expect(primaryStream).not.toHaveBeenCalled()

    // Bare context without fiber/slot also refuses primary fallback when allowPrimaryFallback is false.
    const bareCtx = {
      logger: { debug: vi.fn(), warn: vi.fn() },
      get: (key: string) => (key === 'llm' ? { prepareCall: primaryPrepare, stream: primaryStream } : undefined),
    } as never
    expect(await runBoundedEphemeralLlmCall({
      ctx: bareCtx,
      agent,
      prompt: 'bare context task',
      maxOutputTokens: 128,
      maxResponseChars: 512,
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    })).toEqual({ status: 'unavailable' })
    await expect(runBoundedEphemeralLlmCall({
      ctx: bareCtx,
      agent,
      prompt: 'bare context task',
      maxOutputTokens: 128,
      maxResponseChars: 512,
      timeoutMs: 2_000,
      signal: new AbortController().signal,
      throwOnUnavailable: true,
    })).rejects.toThrow(/辅助模型不可用/u)
    expect(primaryPrepare).not.toHaveBeenCalled()
    expect(primaryStream).not.toHaveBeenCalled()
    store.close()
  })

  it('normalizes partial-cloud RRF by matched channels, warms cold records beyond batch slice, and reads env/launchEnv Bailian keys', async () => {
    // 1) readMemoryBailianKey supports record.env map and launchEnv fallback
    const bailianKeyId = credentialKey('llm-pi-ai', 'aliyun-bailian')
    const envRecordCreds = {
      resolve: async () => undefined,
      readRecord: async (id: unknown) => (id === bailianKeyId ? { kind: 'api-key' as const, env: { DASHSCOPE_API_KEY: 'sk-record-env-key' } } : undefined),
    }
    expect(await readMemoryBailianKey(envRecordCreds as never, {})).toBe('sk-record-env-key')
    expect(await readMemoryBailianKey(undefined, {}, name => name === 'DASHSCOPE_API_KEY' ? 'sk-launch-env-key' : undefined)).toBe('sk-launch-env-key')

    // 2) Partial-cloud RRF: cloud-authorized record that hits lexical ONLY is NOT halved below non-cloud lexical rank 1
    const dir = await makeTempDir('avenlo-p2-rrf-')
    const wsAuth = 'ws-auth' as import('@deepseek-ai/dsh-workspace').WorkspaceId
    const s1 = SessionId('s-p2-rrf')
    const view: MemoryView = { sessionId: s1, workspaceId: wsAuth }
    const store = await MemoryStore.open(
      dir,
      {},
      () => view,
      undefined,
      undefined,
      () => ({
        mode: 'remote',
        fingerprint: 'remote-rrf-test',
        hasAnyAuthorizedScope: true,
        isScopeAuthorized: scope => scope.kind === 'workspace',
        embedBatch: async texts => texts.map(text => text.includes('量子') ? [1, 0] : [0, 1]),
      }),
    )
    // Cloud-authorized record: strong lexical hit for "蓝牙耳机", orthogonal vector (misses vector threshold)
    await store.remember({
      category: 'user_fact',
      text: '团队调试蓝牙耳机低延迟固件参数清单',
      scope: { kind: 'workspace', workspaceId: wsAuth },
      source: { sessionId: s1, seqs: [1], detail: 'ws', nature: 'reported' },
    }, view)
    // Non-cloud record: weaker lexical hit for "蓝牙耳机"
    await store.remember({
      category: 'user_fact',
      text: '日常备用蓝牙设备记录说明',
      scope: { kind: 'global' },
      source: { sessionId: s1, seqs: [2], detail: 'g', nature: 'reported' },
    }, view)

    await store.warmVectorsAsync()
    const partial = await store.recallDetailed('蓝牙耳机 固件', view, undefined, 2, undefined, { readOnly: true })
    expect(partial.mode).toBe('hybrid-partial')
    expect(partial.records[0]?.text).toContain('蓝牙耳机低延迟固件')

    // 3) warmVectorsAsync warms cold records past the first batch without prematurely slicing cached records
    for (let i = 0; i < 6; i += 1) {
      await store.remember({
        category: 'user_fact',
        text: `测试工作区冷启动预热卡片编号 ${String(i)}`,
        scope: { kind: 'workspace', workspaceId: wsAuth },
        source: { sessionId: s1, seqs: [10 + i], detail: `w${String(i)}`, nature: 'reported' },
      }, view)
    }
    const batch1 = await store.warmVectorsAsync(undefined, 4)
    expect(batch1.warmed).toBe(4)
    const batch2 = await store.warmVectorsAsync(undefined, 4)
    expect(batch2.warmed).toBeGreaterThanOrEqual(2)
    store.close()
  })

  it('syncs LLM aliases into 2-hop PPR for pre-step renderRelevantContext, keeps partial-cloud RRF strictly monotonic, and wires avenlo_memory_study_review tool', async () => {
    // 1. applyModelIndexEntries updates SQLite 2-hop bipartite PPR graph & pre-step renderRelevantContext expands via shared alias
    const dir = await makeTempDir('avenlo-p2-ppr-rrf-')
    const wsId = 'ws-p2-ppr' as import('@deepseek-ai/dsh-workspace').WorkspaceId
    const s1 = SessionId('s-p2-ppr')
    const view: MemoryView = { sessionId: s1, workspaceId: wsId }
    const store = await MemoryStore.open(
      dir,
      {},
      () => view,
      undefined,
      undefined,
      () => ({
        mode: 'remote',
        fingerprint: 'remote-mono-test',
        hasAnyAuthorizedScope: true,
        isScopeAuthorized: scope => scope.kind === 'workspace',
        embedBatch: async texts => texts.map((text) => {
          if (text.includes('量子纠缠协议')) return [1, 0]
          if (text.includes('核心量子网关')) return [0.95, 0.05]
          return [0, 1]
        }),
      }),
    )

    const seedRes = await store.remember({
      category: 'user_fact',
      text: '服务冷启动延迟排查入口在网关层',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [1], detail: 'a', nature: 'reported' },
    }, view)
    const neighborRes = await store.remember({
      category: 'user_fact',
      text: '预热连接池需要提前分配十个长连接',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [2], detail: 'b', nature: 'reported' },
    }, view)
    const nowIso = new Date().toISOString()
    store.applyModelIndexEntries([
      {
        id: seedRes.record!.id,
        revisionHash: 'rev1',
        domain: 'project',
        kind: 'pitfall',
        aliases: ['latency_bridge_entity'],
        tags: ['perf'],
        enrichedBy: 'llm',
        updatedAt: nowIso,
      },
      {
        id: neighborRes.record!.id,
        revisionHash: 'rev2',
        domain: 'project',
        kind: 'convention',
        aliases: ['latency_bridge_entity'],
        tags: ['perf'],
        enrichedBy: 'llm',
        updatedAt: nowIso,
      },
    ])
    // Query matches seedRes lexically only; 2-hop PPR via shared LLM alias MUST pull neighborRes into pre-step recalled context!
    const preStepCtx = store.renderRelevantContext(s1, new Set(), '服务冷启动延迟排查', view, new Set(), 2048, 3)
    expect(preStepCtx).toContain('网关层')
    expect(preStepCtx).toContain('预热连接池')

    // 2. Partial-cloud RRF strict monotonicity: dual-hit cloud card MUST strictly beat single-hit cloud card
    const dualHit = await store.remember({
      category: 'user_fact',
      text: '核心量子网关配置参数手册',
      domain: 'project',
      kind: 'reference',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [3], detail: 'dual', nature: 'reported' },
    }, view)
    const lexOnlyCloud = await store.remember({
      category: 'user_fact',
      text: '量子配置参数普通备用记录',
      domain: 'project',
      kind: 'reference',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [4], detail: 'lexonly', nature: 'reported' },
    }, view)
    await store.remember({
      category: 'user_fact',
      text: '非云端全局普通配置说明',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: s1, seqs: [5], detail: 'noncloud', nature: 'reported' },
    }, view)
    await store.warmVectorsAsync()
    const mono = await store.recallDetailed('量子纠缠协议 配置参数', view, undefined, 3, undefined, { readOnly: true })
    expect(mono.mode).toBe('hybrid-partial')
    expect(mono.records[0]?.id).toBe(dualHit.record!.id)
    expect(mono.records.some(r => r.id === lexOnlyCloud.record!.id)).toBe(true)

    // 2b. Bivariate strict monotonicity: cloud card with (lexRank=2, vecRank=0) MUST beat cloud card with (lex=miss, vecRank=0)
    const dirMono = await makeTempDir('avenlo-p2-bivar-')
    const storeMono = await MemoryStore.open(
      dirMono,
      {},
      () => view,
      undefined,
      undefined,
      () => ({
        mode: 'remote',
        fingerprint: 'remote-bivar-test',
        hasAnyAuthorizedScope: true,
        isScopeAuthorized: scope => scope.kind === 'workspace',
        embedBatch: async texts => texts.map((text) => {
          if (text.includes('星云引擎')) return [1, 0]
          if (text.includes('超导磁体双通道')) return [0.99, 0.01]
          if (text.includes('纯语义单通道')) return [0.99, 0.01]
          return [0, 1]
        }),
      }),
    )
    // Two stronger lexical matches push dualCard to lexRank >= 2
    await storeMono.remember({
      category: 'user_fact',
      text: '星云引擎调优指南第一条',
      scope: { kind: 'global' },
      source: { sessionId: s1, seqs: [20], detail: 'g1', nature: 'reported' },
    }, view)
    await storeMono.remember({
      category: 'user_fact',
      text: '星云引擎调优指南第二条',
      scope: { kind: 'global' },
      source: { sessionId: s1, seqs: [21], detail: 'g2', nature: 'reported' },
    }, view)
    const pureVecOnly = (await storeMono.remember({
      category: 'user_fact',
      text: '纯语义单通道完全不含查询词',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [22], detail: 'vec', nature: 'reported' },
    }, view)).record!
    const dualWeakLex = (await storeMono.remember({
      category: 'user_fact',
      text: '超导磁体双通道附带星云调优备注',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: s1, seqs: [23], detail: 'dual', nature: 'reported' },
    }, view)).record!
    await storeMono.warmVectorsAsync()
    const bivar = await storeMono.recallDetailed('星云引擎 调优', view, undefined, 4, undefined, { readOnly: true })
    expect(bivar.mode).toBe('hybrid-partial')
    const idxDual = bivar.records.findIndex(r => r.id === dualWeakLex.id)
    const idxVecOnly = bivar.records.findIndex(r => r.id === pureVecOnly.id)
    expect(idxDual).toBeGreaterThanOrEqual(0)
    expect(idxVecOnly).toBeGreaterThanOrEqual(0)
    expect(idxDual).toBeLessThan(idxVecOnly)
    storeMono.close()

    // 3. avenlo_memory_study_review tool advances FSRS-6 mastery for study card and blocks non-study card
    const studyRes = await store.remember({
      category: 'user_fact',
      text: '贝叶斯定理条件概率公式推导薄弱点',
      domain: 'study',
      kind: 'weak_concept',
      topic: '概率论',
      mastery: 'weak',
      scope: { kind: 'global' },
      source: { sessionId: s1, seqs: [6], detail: 'study', nature: 'reported' },
    }, view)
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown> }>()
    const fakeAgent: Record<string, unknown> = {
      id: 'root-study-agent',
      session: {
        id: s1,
        header: { origin: 'user' },
        snapshotEvents: () => [{ seq: 7, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我独立把贝叶斯公式推导出来了' }] } }],
        isOwnSeq: () => true,
      },
      ctx: {
        get: (key: string) => (key === 'agents' ? { get: (id: string) => (id === 'root-study-agent' ? fakeAgent : undefined), roots: () => [fakeAgent] } : undefined),
        tools: {
          register: (def: {
            name: string
            execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown>
          }) => {
            tools.set(def.name, def)
            return () => { tools.delete(def.name) }
          },
        },
      },
    }
    const host = new MemoryHost(store, async () => { throw new Error('unused') })
    const dispose = registerMemoryTools(
      fakeAgent as never,
      store,
      host,
      new AbortController().signal,
      async () => ({
        events: [{ seq: 7, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我独立把贝叶斯公式推导出来了' }] } }],
        [Symbol.dispose]() {},
      }) as never,
    )
    const studyTool = tools.get('avenlo_memory_study_review')
    expect(studyTool).toBeDefined()
    const out = await studyTool!.execute(
      { id: studyRes.record!.id, rating: 3, source_seq: 7 },
      { agent: fakeAgent, signal: new AbortController().signal, rootCallId: 'rc-1' },
    ) as { result: string }
    const parsedOut = JSON.parse(out.result) as { reps: number; mastery: string; nextReviewAt: string }
    expect(parsedOut.reps).toBe(1)
    expect(parsedOut.mastery).toBe('reviewing')
    expect(typeof parsedOut.nextReviewAt).toBe('string')
    // renderDueStudyContext exposes record id so the model can pass it to avenlo_memory_study_review
    const dueSlot = store.renderDueStudyContext(view, 3, Date.now() + 30 * 86_400_000)
    expect(dueSlot).toContain(studyRes.record!.id)

    await expect(
      studyTool!.execute(
        { id: seedRes.record!.id, rating: 3, source_seq: 7 },
        { agent: fakeAgent, signal: new AbortController().signal, rootCallId: 'rc-2' },
      ),
    ).rejects.toThrow(/仅学习域条目支持 FSRS 复测推进/u)
    dispose()

    // Non-direct / denied user phrasing MUST be blocked by avenlo_memory_study_review
    const disposeDenied = registerMemoryTools(
      fakeAgent as never,
      store,
      host,
      new AbortController().signal,
      async () => ({
        events: [{ seq: 8, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别记这次复测，算了' }] } }],
        [Symbol.dispose]() {},
      }) as never,
    )
    await expect(
      tools.get('avenlo_memory_study_review')!.execute(
        { id: studyRes.record!.id, rating: 4, source_seq: 8 },
        { agent: fakeAgent, signal: new AbortController().signal, rootCallId: 'rc-3' },
      ),
    ).rejects.toThrow()
    disposeDenied()
    store.close()
  })
})
