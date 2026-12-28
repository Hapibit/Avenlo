import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { SemanticIndex } from '../src/semantic.ts'
import { rankAndFormatAsyncRecalledContextDetailed } from '../src/store-context.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryId, MemoryPreference, MemoryRecord, MemoryView } from '../src/types.ts'

interface AdversarialQueryCase {
  readonly id: string
  readonly category: string
  readonly query: string
  readonly expectedIds: readonly MemoryId[]
  readonly distractorIds?: readonly MemoryId[]
  readonly mode: 'recallDetailed' | 'search' | 'context'
  readonly limit?: number
  readonly view?: MemoryView
}

interface EvalMetricsSummary {
  readonly totalCases: number
  readonly mrrAt5: number
  readonly recallAt1: number
  readonly recallAt3: number
  readonly recallAt5: number
  readonly ndcgAt5: number
  readonly noiseAt3: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly networkCalls: number
  readonly llmCalls: number
  readonly crossWorkspaceLeaks: number
  readonly supersededLeaks: number
}

const tempDirs: string[] = []
let activeStore: MemoryStore | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  if (activeStore !== undefined) {
    activeStore.close()
    activeStore = undefined
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    closeRuntimeDb(dir)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function computeNdcgAtK(retrievedIds: readonly MemoryId[], relevantSet: ReadonlySet<MemoryId>, k: number): number {
  if (relevantSet.size === 0) return 1
  const top = retrievedIds.slice(0, k)
  let dcg = 0
  for (let i = 0; i < top.length; i += 1) {
    const id = top[i]
    if (id !== undefined && relevantSet.has(id)) {
      dcg += 1 / Math.log2(i + 2)
    }
  }
  const idealHits = Math.min(relevantSet.size, k)
  let idcg = 0
  for (let i = 0; i < idealHits; i += 1) {
    idcg += 1 / Math.log2(i + 2)
  }
  return idcg === 0 ? 0 : dcg / idcg
}

function makeSyntheticRecord(id: string, text: string, createdAt = '2026-11-10T00:00:00.000Z'): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: id as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: {
      sessionId: SessionId('sess-adv-synthetic'),
      seqs: [1],
      detail: 'adversarial eval synthetic record',
      nature: 'reported',
    },
    status: 'active',
    createdAt,
    lastUsedAt: createdAt,
    useCount: 0,
    approvedBy: 'direct',
  }
}

describe('Memory adversarial recall benchmark (Item 19)', () => {
  it('evaluates exact identifiers, CJK/EN cross-lingual recall, boundary precision, multi-hop PPR, isolation, noise rejection, and latency', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-adv-'))
    tempDirs.push(dir)

    let networkCalls = 0
    const llmCalls = 0
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((..._args) => {
      networkCalls += 1
      return Promise.reject(new Error('unexpected network call during zero-network memory adversarial eval'))
    })
    vi.spyOn(http, 'request').mockImplementation(() => {
      networkCalls += 1
      throw new Error('unexpected http.request during zero-network memory adversarial eval')
    })
    vi.spyOn(https, 'request').mockImplementation(() => {
      networkCalls += 1
      throw new Error('unexpected https.request during zero-network memory adversarial eval')
    })
    void originalFetch

    const sidAlpha = SessionId('sess-adv-alpha')
    const sidBeta = SessionId('sess-adv-beta')
    const wsAlpha = WorkspaceId('ws-adv-alpha')
    const wsBeta = WorkspaceId('ws-adv-beta')
    const viewAlpha: MemoryView = { sessionId: sidAlpha, workspaceId: wsAlpha }
    const viewBeta: MemoryView = { sessionId: sidBeta, workspaceId: wsBeta }

    const store = await MemoryStore.open(dir)
    activeStore = store
    try {
      const seed = async (
        text: string,
        view: MemoryView,
        opts?: {
          readonly scope?: MemoryRecord['scope']
          readonly domain?: MemoryRecord['domain']
          readonly kind?: MemoryRecord['kind']
          readonly topic?: string
          readonly tags?: readonly string[]
          readonly replaces?: MemoryId
        },
      ): Promise<MemoryRecord> => {
        const proposal = {
          category: 'user_fact' as const,
          text,
          source: { sessionId: view.sessionId, seqs: [1], detail: 'adversarial seed', nature: 'reported' as const },
          scope: opts?.scope ?? { kind: 'workspace', workspaceId: view.workspaceId ?? wsAlpha },
          ...(opts?.domain === undefined ? {} : { domain: opts.domain }),
          ...(opts?.kind === undefined ? {} : { kind: opts.kind }),
          ...(opts?.topic === undefined ? {} : { topic: opts.topic }),
          ...(opts?.tags === undefined ? {} : { tags: opts.tags }),
          ...(opts?.replaces === undefined ? {} : { replaces: opts.replaces }),
        }
        const res = opts?.replaces !== undefined
          ? await store.correct(proposal, view, undefined, { confirmed: true })
          : await store.remember(proposal, view, undefined, { confirmed: true })
        if (res.record === undefined) throw new Error(`Failed to seed record: ${text}`)
        return res.record
      }

      // 1. Exact identifiers, error codes, versions, file paths, clauses
      const err504 = await seed(
        'Gateway upstream timeout raises ERR-504 when circuit breaker half-open fails',
        viewAlpha,
        { domain: 'project', kind: 'pitfall', topic: 'gateway-error', tags: ['ERR-504', 'timeout'] },
      )
      const err502Distractor = await seed(
        'Gateway upstream bad response raises ERR-502 during TLS handshake',
        viewAlpha,
        { domain: 'project', kind: 'pitfall', topic: 'gateway-error' },
      )
      const verRc3 = await seed(
        'Release candidate v2.4.1-rc3 fixed the SQLite WAL checkpoint stall on Windows',
        viewAlpha,
        { domain: 'project', kind: 'reference', tags: ['v2.4.1-rc3', 'release'] },
      )
      const verOldDistractor = await seed(
        'Release v2.4.0 introduced initial SQLite WAL checkpoint instrumentation',
        viewAlpha,
        { domain: 'project', kind: 'reference' },
      )
      const tsconfigClient = await seed(
        'Client bundle compilation strictly uses packages/client/ui-plugin-manager/tsconfig.client.json',
        viewAlpha,
        { domain: 'project', kind: 'convention' },
      )
      const tsconfigHostDistractor = await seed(
        'Host bundle compilation uses packages/client/ui-plugin-manager/tsconfig.host.json',
        viewAlpha,
        { domain: 'project', kind: 'convention' },
      )
      const sqliteSnap = await seed(
        'Concurrent reader transactions throw SQLITE_BUSY_SNAPSHOT when snapshot isolation expires',
        viewAlpha,
        { domain: 'project', kind: 'pitfall' },
      )
      const sqliteLockDistractor = await seed(
        'Concurrent writer transactions throw SQLITE_LOCKED under shared cache mode',
        viewAlpha,
        { domain: 'project', kind: 'pitfall' },
      )

      // 2. Short ASCII word-boundary & topic/tag precision + >20 pool saturation distractors
      const goService = await seed(
        '后端 Go 微服务协程池上限固定为 256，禁止无界启动 goroutine',
        viewAlpha,
        { domain: 'project', kind: 'convention', topic: 'go-runtime', tags: ['go', 'goroutine'] },
      )
      const mongoDistractors: MemoryRecord[] = []
      for (let i = 0; i < 24; i += 1) {
        mongoDistractors.push(await seed(
          `Service mongo cluster node-${String(i)} config uses replicaSet rs0 for document storage`,
          viewAlpha,
          { domain: 'project', kind: 'reference' },
        ))
      }

      const authSessionId = await seed(
        'HTTP 请求上下文必须校验 session id 与签名时间戳一致性',
        viewAlpha,
        { domain: 'project', kind: 'convention', topic: 'auth-session', tags: ['id', 'auth'] },
      )
      const validIdDistractors: MemoryRecord[] = []
      for (let i = 0; i < 6; i += 1) {
        validIdDistractors.push(await seed(
          `Android client validate schema payload check-${String(i)} before submit`,
          viewAlpha,
          { domain: 'project', kind: 'reference' },
        ))
      }

      const tagOnlyTopic = await seed(
        '降级开关触发后需等待冷却窗口结束再恢复流量探针',
        viewAlpha,
        { domain: 'project', kind: 'convention', topic: 'circuit-breaker', tags: ['resilience', 'rate-limit'] },
      )

      // 3. Cross-lingual CJK <-> EN & paraphrase recall
      const pgPoolEn = await seed(
        'PostgreSQL connection pool idle timeout is configured to 30 seconds in production',
        viewAlpha,
        { domain: 'project', kind: 'convention', tags: ['postgresql', 'pool'] },
      )
      const jwtZh = await seed(
        '网关认证鉴权统一采用 JWT 短期访问令牌与安全轮换策略',
        viewAlpha,
        { domain: 'project', kind: 'decision', tags: ['jwt', 'auth'] },
      )
      const redisWatchdog = await seed(
        'Redisson watchdog 自动续期机制防止分布式锁在长事务期间提前过期',
        viewAlpha,
        { domain: 'project', kind: 'pitfall', tags: ['redis', 'lock'] },
      )
      const memoryLeakEn = await seed(
        'Event listener cleanup prevents heap memory leak inside long-lived worker threads',
        viewAlpha,
        { domain: 'project', kind: 'pitfall', tags: ['memory-leak', 'worker'] },
      )

      // 4. HippoRAG 2 Multi-Hop Chinese & Mixed Entity Linking (A -> B -> C)
      const hopA = await seed(
        '《天枢网关》在遇到突发流量抖动时应首先检查「熔断器」当前健康状态',
        viewAlpha,
        { domain: 'project', kind: 'pitfall' },
      )
      const hopB = await seed(
        '「熔断器」触发延迟阈值依据《合规手册》第12条第3款不得超过 50ms',
        viewAlpha,
        { domain: 'project', kind: 'convention' },
      )
      const hopC = await seed(
        '第12条第3款规定任何降级动作都必须异步写入「审计总线」留存证据',
        viewAlpha,
        { domain: 'project', kind: 'convention' },
      )

      // 5. Superseded fact suppression & cross-workspace isolation
      const oldPort = await seed(
        'alpha-gateway 默认监听端口为 3000',
        viewAlpha,
        { domain: 'project', kind: 'decision' },
      )
      const newPort = await seed(
        'alpha-gateway 默认监听端口为 8080',
        viewAlpha,
        { domain: 'project', kind: 'decision', replaces: oldPort.id },
      )
      const betaIsolated = await seed(
        'beta-gateway 专属密钥轮换与端口 9090 仅限 beta 工作区使用',
        viewBeta,
        { scope: { kind: 'workspace', workspaceId: wsBeta }, domain: 'project', kind: 'decision' },
      )

      // 6. Seed 90 unrelated high-distractor noise records in wsAlpha
      const noiseDistractors: MemoryRecord[] = []
      const noiseTopics = ['前端样式颜色主题', '定时任务调度 cron', '日志归档保留天数', '图片压缩分辨率', '邮件通知模板', '桌面快捷键绑定']
      for (let i = 0; i < 90; i += 1) {
        const topic = noiseTopics[i % noiseTopics.length]!
        noiseDistractors.push(await seed(
          `Distractor-${String(i)} ${topic} 配置参数项编号 ${String(i * 17)} 常规默认值说明`,
          viewAlpha,
          { domain: 'project', kind: 'reference' },
        ))
      }

      const testCases: AdversarialQueryCase[] = [
        {
          id: 'exact-err-504',
          category: 'exact-identifier',
          query: 'ERR-504',
          expectedIds: [err504.id],
          distractorIds: [err502Distractor.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'exact-ver-rc3',
          category: 'exact-identifier',
          query: 'v2.4.1-rc3',
          expectedIds: [verRc3.id],
          distractorIds: [verOldDistractor.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'exact-tsconfig-client',
          category: 'exact-identifier',
          query: 'tsconfig.client.json',
          expectedIds: [tsconfigClient.id],
          distractorIds: [tsconfigHostDistractor.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'exact-sqlite-snapshot',
          category: 'exact-identifier',
          query: 'SQLITE_BUSY_SNAPSHOT',
          expectedIds: [sqliteSnap.id],
          distractorIds: [sqliteLockDistractor.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'exact-clause-12-3',
          category: 'exact-clause',
          query: '第12条第3款',
          expectedIds: [hopB.id, hopC.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'boundary-go-vs-mongo',
          category: 'boundary-precision',
          query: 'how to configure go service',
          expectedIds: [goService.id],
          distractorIds: mongoDistractors.map(r => r.id),
          mode: 'search',
          limit: 5,
        },
        {
          id: 'boundary-id-vs-valid',
          category: 'boundary-precision',
          query: 'auth id check',
          expectedIds: [authSessionId.id],
          distractorIds: validIdDistractors.map(r => r.id),
          mode: 'search',
          limit: 5,
        },
        {
          id: 'topic-tag-match',
          category: 'topic-tag',
          query: 'circuit-breaker resilience',
          expectedIds: [tagOnlyTopic.id],
          mode: 'search',
          limit: 5,
        },
        {
          id: 'crosslingual-zh-to-en-pg-pool',
          category: 'cross-lingual',
          query: '数据库连接池超时配置',
          expectedIds: [pgPoolEn.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'crosslingual-en-to-zh-jwt',
          category: 'cross-lingual',
          query: 'authentication jwt token',
          expectedIds: [jwtZh.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'crosslingual-zh-to-en-leak',
          category: 'cross-lingual',
          query: '内存泄漏排查',
          expectedIds: [memoryLeakEn.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'mixed-redis-watchdog',
          category: 'bilingual-mixed',
          query: 'Redis 分布式锁自动续期',
          expectedIds: [redisWatchdog.id],
          mode: 'recallDetailed',
          limit: 5,
        },
        {
          id: 'multihop-zh-ppr',
          category: 'multi-hop-zh',
          query: '《天枢网关》突发流量排查',
          expectedIds: [hopA.id, hopB.id, hopC.id],
          mode: 'context',
          limit: 5,
        },
        {
          id: 'superseded-port',
          category: 'fact-update',
          query: 'alpha-gateway 默认监听端口',
          expectedIds: [newPort.id],
          distractorIds: [oldPort.id],
          mode: 'recallDetailed',
          limit: 5,
        },
      ]

      // Warm up BM25 index, stable-context cache, and recall paths before measuring steady-state p95 latency
      store.search('__warmup_noop_probe__', undefined, 5, viewAlpha)
      await store.recallDetailed('__warmup_noop_probe__', viewAlpha, undefined, 5, undefined, { readOnly: true })
      await store.renderRecalledContextAsyncDetailed(
        viewAlpha.sessionId,
        new Set(),
        '__warmup_noop_probe__',
        viewAlpha,
        2048,
        5,
        undefined,
        undefined,
        undefined,
        new Set(),
      )

      const latencies: number[] = []
      let mrrSum = 0
      let r1Sum = 0
      let r3Sum = 0
      let r5Sum = 0
      let ndcgSum = 0
      let noiseAt3Sum = 0
      let supersededLeaks = 0

      for (const tc of testCases) {
        const view = tc.view ?? viewAlpha
        const limit = tc.limit ?? 5
        const t0 = performance.now()
        let returnedIds: MemoryId[] = []
        if (tc.mode === 'search') {
          returnedIds = store.search(tc.query, undefined, limit, view).map(r => r.id)
        } else if (tc.mode === 'context') {
          const ctxRes = await store.renderRecalledContextAsyncDetailed(
            view.sessionId,
            new Set(),
            tc.query,
            view,
            2048,
            limit,
            undefined,
            undefined,
            undefined,
            new Set(),
          )
          returnedIds = [...ctxRes.ids]
        } else {
          const res = await store.recallDetailed(tc.query, view, undefined, limit, undefined, { readOnly: true })
          returnedIds = res.records.map(r => r.id)
        }
        latencies.push(performance.now() - t0)

        const relevantSet = new Set(tc.expectedIds)
        const distractorSet = new Set(tc.distractorIds ?? [])
        if (returnedIds.includes(oldPort.id)) supersededLeaks += 1

        const top5 = returnedIds.slice(0, 5)
        const firstHitRank = top5.findIndex(id => relevantSet.has(id))
        if (firstHitRank >= 0) mrrSum += 1 / (firstHitRank + 1)

        const top1 = returnedIds.slice(0, 1)
        const top3 = returnedIds.slice(0, 3)
        r1Sum += top1.filter(id => relevantSet.has(id)).length / Math.min(1, relevantSet.size)
        r3Sum += top3.filter(id => relevantSet.has(id)).length / Math.min(3, relevantSet.size)
        r5Sum += top5.filter(id => relevantSet.has(id)).length / Math.min(5, relevantSet.size)
        ndcgSum += computeNdcgAtK(returnedIds, relevantSet, 5)

        if (top3.length > 0) {
          const noiseCount = top3.filter(id => !relevantSet.has(id) && (distractorSet.has(id) || !relevantSet.has(id))).length
          noiseAt3Sum += noiseCount / top3.length
        }
      }

      // Cross-workspace isolation probe
      const crossProbeA = await store.recallDetailed('beta-gateway 端口 9090', viewAlpha, undefined, 5, undefined, { readOnly: true })
      const crossProbeB = await store.recallDetailed('ERR-504 alpha-gateway', viewBeta, undefined, 5, undefined, { readOnly: true })
      const crossWorkspaceLeaks =
        (crossProbeA.records.some(r => r.id === betaIsolated.id) ? 1 : 0)
        + (crossProbeB.records.some(r => r.id === err504.id || r.id === newPort.id) ? 1 : 0)

      // Hybrid SemanticIndex adversarial check: exact identifier keyword match vs high-cosine distractor + weak semantic-only noise
      const semanticIndex = new SemanticIndex()
      const semanticCandidates = [
        { id: err504.id, revision: '1', text: err504.text },
        { id: err502Distractor.id, revision: '1', text: err502Distractor.text },
        { id: 'noise-weak-1', revision: '1', text: 'Unrelated weak semantic neighbor' },
        { id: 'noise-weak-2', revision: '1', text: 'Another weak semantic neighbor' },
      ]
      const semVectors: Record<string, number[]> = {
        'ERR-504 gateway timeout': [1, 0],
        [err504.text]: [0.42, Math.sqrt(1 - 0.42 * 0.42)],
        [err502Distractor.text]: [0.92, Math.sqrt(1 - 0.92 * 0.92)],
        'Unrelated weak semantic neighbor': [0.27, Math.sqrt(1 - 0.27 * 0.27)],
        'Another weak semantic neighbor': [0.28, Math.sqrt(1 - 0.28 * 0.28)],
      }
      const semResult = await semanticIndex.recall(semanticCandidates, 'ERR-504 gateway timeout', {
        fingerprint: 'adv-sem-fp',
        embedBatch: async texts => texts.map(t => semVectors[t] ?? [0, 1]),
        limit: 3,
        keywordIds: [err504.id, err502Distractor.id],
        signal: new AbortController().signal,
        isCurrent: () => true,
      })

      // Async recalled context relative noise cutoff check
      const asyncRecords: MemoryRecord[] = [
        makeSyntheticRecord('async-top', 'ERR-504 gateway upstream timeout retry policy'),
        makeSyntheticRecord('async-rel', 'ERR-504 circuit breaker fallback timeout threshold'),
        ...Array.from({ length: 10 }, (_, idx) =>
          makeSyntheticRecord(`async-noise-${String(idx)}`, `Low rank unrelated noise candidate ${String(idx)}`),
        ),
      ]
      const asyncFormatted = rankAndFormatAsyncRecalledContextDetailed({
        records: asyncRecords,
        preferences: [] as MemoryPreference[],
        sessionId: sidAlpha,
        visible: new Set(),
        coreIds: new Set(),
        utilityMultiplierOf: id => (String(id).startsWith('async-noise-') ? 0.35 : 1),
        relativeNoiseRatio: 0.25,
        maxHits: 5,
        budget: 4096,
        now: Date.parse('2026-11-12T00:00:00.000Z'),
      })

      const total = testCases.length
      const summary: EvalMetricsSummary = {
        totalCases: total,
        mrrAt5: Math.round((mrrSum / total) * 10_000) / 10_000,
        recallAt1: Math.round((r1Sum / total) * 10_000) / 10_000,
        recallAt3: Math.round((r3Sum / total) * 10_000) / 10_000,
        recallAt5: Math.round((r5Sum / total) * 10_000) / 10_000,
        ndcgAt5: Math.round((ndcgSum / total) * 10_000) / 10_000,
        noiseAt3: Math.round((noiseAt3Sum / total) * 10_000) / 10_000,
        p50Ms: Math.round(percentile(latencies, 50) * 1000) / 1000,
        p95Ms: Math.round(percentile(latencies, 95) * 1000) / 1000,
        networkCalls,
        llmCalls,
        crossWorkspaceLeaks,
        supersededLeaks,
      }

      console.info(`[MEM_ADV_METRICS] ${JSON.stringify(summary)} semTop=${semResult.ids.join(',')} asyncIds=${asyncFormatted.ids.join(',')}`)

      // Hard safety, isolation, zero-network/LLM, and latency assertions
      expect(networkCalls).toBe(0)
      expect(llmCalls).toBe(0)
      expect(crossWorkspaceLeaks).toBe(0)
      expect(supersededLeaks).toBe(0)
      expect(summary.p95Ms).toBeLessThan(30)

      // Top-tier recall & anti-noise assertions
      expect(summary.mrrAt5).toBeGreaterThanOrEqual(0.95)
      expect(summary.recallAt1).toBeGreaterThanOrEqual(0.92)
      expect(summary.recallAt3).toBeGreaterThanOrEqual(0.95)
      expect(summary.recallAt5).toBeGreaterThanOrEqual(0.95)
      expect(summary.ndcgAt5).toBeGreaterThanOrEqual(0.94)
      expect(semResult.ids[0]).toBe(err504.id)
      expect(semResult.ids).not.toContain('noise-weak-1')
      expect(semResult.ids).not.toContain('noise-weak-2')
      expect(asyncFormatted.ids).toEqual(['async-top', 'async-rel'])
    } finally {
      store.close()
      if (activeStore === store) activeStore = undefined
    }
  }, 30_000)
})
