import { existsSync, utimesSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { createInitialBeliefState } from '../src/belief-engine.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { buildAutonomousRecoveryProposal } from '../src/experience.ts'
import { computeAdoptedMemoryIds, evaluateTurnCausalOutcome } from '../src/retrieval-harness.ts'
import {
  closeAllRuntimeDbs,
  closeRuntimeDb,
  getRuntimeDbPoolStats,
  MemoryRuntimeDb,
  runBipartitePPR,
} from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryId, MemoryRecord, MemoryView } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllRuntimeDbs()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix = 'avenlo-m2-hardening-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(params: {
  readonly id: string
  readonly text: string
  readonly sessionId: SessionId
  readonly scope?: MemoryRecord['scope']
  readonly status?: MemoryRecord['status']
  readonly validTo?: string
}): MemoryRecord {
  const branded = memoryId(params.id)
  return {
    id: branded,
    factId: branded,
    category: 'user_fact',
    text: params.text,
    scope: params.scope ?? { kind: 'global' },
    source: { sessionId: params.sessionId, seqs: [1], detail: 'm2 hardening', nature: 'reported' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-01T00:00:00.000Z',
    useCount: 0,
    status: params.status ?? 'active',
    approvedBy: 'test',
    ...(params.validTo === undefined ? {} : { validTo: params.validTo }),
  }
}

class QuietMockAdapter extends LlmAdapter {
  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('M2 Hardening: SQLite Pool, json_each Cache, Lazy PPR & Belief Persistence', () => {
  it('reuses pooled handle across own-process writes and WAL checkpoints while preserving external utimesSync eviction', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    const sid = SessionId('sess-m2-pool')
    const baseStats = getRuntimeDbPoolStats()

    const recs = Array.from({ length: 12 }, (_, idx) =>
      makeRecord({
        id: `pool-rec-${idx}`,
        text: `SQLite 连接池一致性条目 ${idx}：使用 WAL 与预编译语句`,
        sessionId: sid,
      }),
    )
    runtimeDb.syncRecords(recs, 1)
    expect(runtimeDb.setMetaValue('phase', 'step1')).toBe(true)
    expect(runtimeDb.upsertBeliefState(recs[0]!.id, createInitialBeliefState({ trustTier: 'T2_CONSOLIDATED' }))).toBe(true)
    expect(runtimeDb.checkpointWal('TRUNCATE')).toBe(true)
    expect(runtimeDb.getMetaValue('phase')).toBe('step1')
    expect(runtimeDb.checkpointWal('FULL')).toBe(true)
    expect(runtimeDb.loadBeliefStates([recs[0]!.id]).get(recs[0]!.id)?.confidence).toBe(0.6)

    const afterOwnWrites = getRuntimeDbPoolStats()
    expect(afterOwnWrites.identityEvictions - baseStats.identityEvictions).toBe(0)
    expect(afterOwnWrites.totalOpens - baseStats.totalOpens).toBe(1)

    // External mtime shift via utimesSync MUST still trigger identity eviction & clean reopen
    const future = new Date(Date.now() + 120_000)
    utimesSync(runtimeDb.getDbPath(), future, future)
    expect(runtimeDb.getMetaValue('phase')).toBe('step1')
    const afterExternalShift = getRuntimeDbPoolStats()
    expect(afterExternalShift.identityEvictions - afterOwnWrites.identityEvictions).toBe(1)
    expect(afterExternalShift.totalOpens - afterOwnWrites.totalOpens).toBe(1)
  })

  it('keeps prepared statement cache bounded with json_each across varying batch sizes in loadVectorsBatch and loadRetrievalStats', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    const fp = 'test-embed-model-v1'
    const ids = Array.from({ length: 25 }, (_, i) => memoryId(`vec-batch-${i}`))

    expect(
      runtimeDb.saveVectors(
        ids.map((id, idx) => ({ id, revision: `rev-${idx}`, vector: [1, idx + 0.5, 0.25] })),
        fp,
      ),
    ).toBe(true)
    runtimeDb.recordRetrievalStats(
      ids.map(id => ({ id, baseUseCount: 1 })),
      '2026-12-10T01:00:00.000Z',
    )

    // Warm the static json_each statements once
    runtimeDb.loadVectorsBatch([{ id: ids[0]!, revision: 'rev-0' }], fp)
    runtimeDb.loadRetrievalStats([ids[0]!])
    const afterWarm = getRuntimeDbPoolStats()

    // Vary batch sizes from 2..25: zero new statement cache misses!
    for (let n = 2; n <= 25; n += 1) {
      const vecSlice = ids.slice(0, n).map((id, idx) => ({ id, revision: `rev-${idx}` }))
      const vecs = runtimeDb.loadVectorsBatch(vecSlice, fp)
      expect(vecs.size).toBe(n)
      const stats = runtimeDb.loadRetrievalStats(ids.slice(0, n))
      expect(stats.size).toBe(n)
    }

    const afterVarying = getRuntimeDbPoolStats()
    expect(afterVarying.statementCacheMisses - afterWarm.statementCacheMisses).toBe(0)
    expect(afterVarying.statementCacheHits - afterWarm.statementCacheHits).toBeGreaterThanOrEqual(48)
  })

  it('matches brute-force visible-subgraph PPR scores via lazy 2-hop expansion while excluding invisible/expired cards', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    const sid = SessionId('sess-ppr-lazy')

    const cSeed = makeRecord({ id: 'ppr-seed', text: 'PostgreSQL 连接池超时排查', sessionId: sid })
    const cHop1 = makeRecord({ id: 'ppr-hop1', text: 'PostgreSQL 与 Redis 熔断阈值设定', sessionId: sid })
    const cHop2 = makeRecord({ id: 'ppr-hop2', text: 'Redis 队列积压与重试上限配置', sessionId: sid })
    const cExpired = makeRecord({
      id: 'ppr-expired',
      text: 'PostgreSQL 旧版废弃参数',
      sessionId: sid,
      validTo: '2026-01-01T00:00:00.000Z',
    })
    const cUnrelated = makeRecord({ id: 'ppr-unrelated', text: 'Kubernetes Ingress TLS 证书续期', sessionId: sid })
    runtimeDb.syncRecords([cSeed, cHop1, cHop2, cExpired, cUnrelated], 1)

    const seeds = new Map<string, number>([[cSeed.id, 1]])
    const visible = new Set<string>([cSeed.id, cHop1.id, cHop2.id, cExpired.id, cUnrelated.id])
    const nowMs = Date.parse('2026-12-10T00:00:00.000Z')
    const recordsById = new Map<string, MemoryRecord>([
      [cSeed.id, cSeed],
      [cHop1.id, cHop1],
      [cHop2.id, cHop2],
      [cExpired.id, cExpired],
      [cUnrelated.id, cUnrelated],
    ])

    const lazyScores = runtimeDb.expandWithBipartitePPR(seeds, visible, { recordsById, nowMs })
    expect(lazyScores.has(cExpired.id)).toBe(false)
    expect(lazyScores.has(cUnrelated.id)).toBe(false)
    expect(lazyScores.get(cHop1.id) ?? 0).toBeGreaterThan(0)

    // Compare against explicit full-visible-subgraph runBipartitePPR equivalence
    const rawEntities = new Map<string, string[]>()
    const rawEntityToCards = new Map<string, string[]>()
    const seedTokens: [MemoryId, string[]][] = [
      [cSeed.id, ['tech:postgresql']],
      [cHop1.id, ['tech:postgresql', 'tech:redis']],
      [cHop2.id, ['tech:redis']],
    ]
    for (const [cid, ents] of seedTokens) {
      rawEntities.set(cid, ents)
      for (const eid of ents) {
        const list = rawEntityToCards.get(eid) ?? []
        list.push(cid)
        rawEntityToCards.set(eid, list)
      }
    }
    const brute = runBipartitePPR(seeds, rawEntities, rawEntityToCards)
    expect(lazyScores.size).toBe(brute.size)
    for (const [cardId, score] of brute.entries()) {
      expect(lazyScores.get(cardId)).toBeCloseTo(score, 12)
    }
  })

  it('persists belief_states cleanly, leaves missing DB untouched on readonly loadBeliefStates, retries dirty beliefs, and honors readOnly', async () => {
    const missingDir = await makeTempDir('avenlo-m2-missing-')
    const missingDb = new MemoryRuntimeDb(missingDir)
    expect(missingDb.loadBeliefStates().size).toBe(0)
    expect(existsSync(missingDb.getDbPath())).toBe(false)

    const dir = await makeTempDir('avenlo-m2-belief-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    const sid = SessionId('sess-m2-belief')
    const rec1 = makeRecord({ id: 'belief-rec-1', text: '优先使用确定性回归验证', sessionId: sid })
    const rec2 = makeRecord({ id: 'belief-rec-2', text: '超时前先查锁竞争', sessionId: sid })
    runtimeDb.syncRecords([rec1, rec2], 1)

    const tracker = new MemoryUsageTracker()
    // readOnly: true MUST be strictly side-effect-free
    tracker.recordRetrievalFeedback(
      runtimeDb,
      { kind: 'causal_verified_pass', recordIds: [rec1.id] },
      { readOnly: true },
    )
    expect(tracker.effectiveBeliefOf({ id: rec1.id })).toBeUndefined()
    expect(tracker.hasDirtyUsage()).toBe(false)
    expect(runtimeDb.loadBeliefStates().size).toBe(0)

    // Simulate failed SQLite write on a blocking non-directory path, then recover in prepareDirtyUsageFlush
    const blockerFile = join(await makeTempDir('avenlo-m2-blocker-'), 'not-a-dir')
    await writeFile(blockerFile, 'blocker', 'utf8')
    const brokenDb = new MemoryRuntimeDb(blockerFile)
    tracker.recordRetrievalFeedback(brokenDb, { kind: 'causal_verified_pass', recordIds: [rec1.id] })
    expect(brokenDb.getPersistenceFailureCount()).toBeGreaterThanOrEqual(1)
    expect(brokenDb.getLastPersistenceError()).toBeDefined()
    expect(tracker.hasDirtyUsage()).toBe(true)
    expect(tracker.effectiveBeliefOf({ id: rec1.id })?.supportingEvidence).toBe(1.5)

    // Flush dirty belief + utility + harness meta onto healthy runtimeDb
    const doc: MemoryDocument = { format: 2, records: [rec1, rec2], drafts: [], approvals: [], evolutions: [], cautious: false }
    const plan = tracker.prepareDirtyUsageFlush(doc, runtimeDb)
    tracker.finishDirtyUsageFlush(plan)
    expect(tracker.hasDirtyUsage()).toBe(false)
    expect(runtimeDb.loadBeliefStates([rec1.id]).get(rec1.id)?.supportingEvidence).toBe(1.5)

    // Restart hydration restores persisted beliefs and clears stale reused-tracker entries
    const rehydrated = new MemoryUsageTracker()
    rehydrated.recordBeliefUpdate(memoryId('stale-belief-only'), 'support')
    rehydrated.hydrateFromRuntimeDb(runtimeDb)
    expect(rehydrated.effectiveBeliefOf({ id: memoryId('stale-belief-only') })).toBeUndefined()
    expect(rehydrated.effectiveBeliefOf({ id: rec1.id })?.supportingEvidence).toBe(1.5)

    // reconcileFromDisk prunes deleted/inactive records and merges disk beliefs
    const docOnlyRec2: MemoryDocument = { format: 2, records: [rec2], drafts: [], approvals: [], evolutions: [], cautious: false }
    const b2 = createInitialBeliefState({ trustTier: 'T1_CONFIRMED', kind: 'feedback' })
    expect(runtimeDb.upsertBeliefState(rec2.id, b2)).toBe(true)
    rehydrated.reconcileFromDisk(runtimeDb, docOnlyRec2)
    expect(rehydrated.effectiveBeliefOf({ id: rec1.id })).toBeUndefined()
    expect(rehydrated.effectiveBeliefOf({ id: rec2.id })).toEqual(b2)

    // purgeCards removes belief_states row from SQLite; clear() empties overlay
    runtimeDb.purgeCards([rec2.id])
    expect(runtimeDb.loadBeliefStates([rec2.id]).size).toBe(0)
    rehydrated.clear()
    expect(rehydrated.effectiveBeliefOf({ id: rec2.id })).toBeUndefined()

    // MemoryStore.forget purges SQLite belief_states via purgeDerivedCards
    const storeDir = await makeTempDir('avenlo-m2-store-purge-')
    const store = await MemoryStore.open(storeDir)
    const view: MemoryView = { sessionId: sid }
    const remembered = (await store.remember({
      category: 'user_fact',
      text: '遗忘记忆时同步清理派生信念表',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'purge check', nature: 'reported' },
    }, view)).record!
    store.recordRetrievalFeedback({ kind: 'causal_verified_pass', recordIds: [remembered.id] })
    const storeDb = new MemoryRuntimeDb(storeDir)
    expect(storeDb.loadBeliefStates([remembered.id]).size).toBe(1)
    await store.forget([remembered.id], new AbortController().signal, [remembered], view)
    expect(storeDb.loadBeliefStates([remembered.id]).size).toBe(0)
    store.close()
  })
})

describe('M2 Hardening: Error-Turn Non-Rewarding, CJK Stopwords & Contrastive Distillation', () => {
  it('never rewards hit_helpful when any tool error occurs, including non-substantive turns in plugin end-to-end flow', async () => {
    const id1 = memoryId('err-gate-1')
    const decision = evaluateTurnCausalOutcome({
      sessionId: 's-err',
      turn: 1,
      reasonKind: 'completed',
      injectedIds: [id1],
      pinnedIds: new Set(),
      adoptedIds: [id1],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'c-err', name: 'vitest', arguments: '', isVerification: true, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(decision).toEqual({
      kind: 'fallback_surface',
      helpfulIds: [],
      unadoptedIds: [],
      nextFailedVerificationStreak: 1,
    })

    // End-to-end plugin test with empty tool arguments and <24 char assistant reply (!isSubstantiveTurn)
    const wsRoot = await makeTempDir('avenlo-m2-idx-ws-')
    const home = await makeTempDir('avenlo-m2-idx-home-')
    vi.stubEnv('DSH_HOME', home)
    const wsId = WorkspaceId('ws-m2-non-sub-err')
    const rootSessionId = SessionId('sess-m2-non-sub-err')
    const memoryDir = join(home, 'avenlo', 'memory')

    const seedStore = await MemoryStore.open(memoryDir)
    let seededId!: MemoryId
    try {
      seedStore.registerWorkspaceRoot(wsId, wsRoot)
      seededId = (await seedStore.remember({
        category: 'user_fact',
        text: '测试前确认端口释放避免 vitest 监听冲突',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: rootSessionId, seqs: [1], detail: 'seed', nature: 'reported' },
      }, { sessionId: rootSessionId, workspaceId: wsId })).record!.id
    } finally {
      seedStore.close()
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }],
      get: (id: WorkspaceId) => (id === wsId ? { id: wsId, path: wsRoot, sessionIds: [rootSessionId] } : undefined),
    } as never)
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new QuietMockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    root.session.append('turn/start', { turn: 1 })
    root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '跑 vitest' }],
      source: { kind: 'user', rpcId: 'u-1' },
    }), { surfaceOp: 'append' })
    const searchRes = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('m2-search-1'),
      arguments: { query: 'vitest' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)

    // Empty-arg failing non-memory tool call + short <24-char reply -> !isSubstantiveTurn
    const failId = ToolCallId('m2-fail-empty-args')
    root.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: failId,
      name: 'vitest',
      arguments: '',
    })
    root.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: failId,
        isError: true,
        content: [{ type: 'text', text: 'failed' }],
      }),
    }, { surfaceOp: 'append' })
    root.session.append('assistant/message', {
      turn: 1,
      step: 2,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '挂了' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    await new Promise(resolveTick => setTimeout(resolveTick, 60))
    const inspectStore = await MemoryStore.open(memoryDir)
    cleanups.push(async () => { inspectStore.close() })
    expect(inspectStore.getRetrievalHarnessState().stats.helpful).toBe(0)
    expect(inspectStore.utilityScoreOf(seededId)).toBeLessThanOrEqual(0)
  })

  it('filters generic CJK stopwords in computeAdoptedMemoryIds while preserving short >=2-bigram pure-CJK matches', () => {
    const genericNoise = {
      id: memoryId('cjk-noise'),
      text: '需要通过配置进行检查，可以使用应该注意的方案',
    }
    const shortPureCjk = {
      id: memoryId('cjk-short'),
      text: '偏好手冲咖啡',
    }
    const threeCharPureCjk = {
      id: memoryId('cjk-3char'),
      text: '写单测',
    }

    const res = computeAdoptedMemoryIds(
      '我们已经通过评审，没有阻塞问题，可以进行发布并准备写单测。',
      [],
      [genericNoise, shortPureCjk, threeCharPureCjk],
    )
    expect(res.adoptedIds).toEqual([threeCharPureCjk.id])
    expect(res.unadoptedIds).toEqual([genericNoise.id, shortPureCjk.id])

    const coffeeRes = computeAdoptedMemoryIds(
      '周末早起做一杯手冲咖啡提神。',
      [],
      [genericNoise, shortPureCjk],
    )
    expect(coffeeRes.adoptedIds).toEqual([shortPureCjk.id])
    expect(coffeeRes.unadoptedIds).toEqual([genericNoise.id])
  })

  it('wires distillContrastiveStrategy into buildAutonomousRecoveryProposal with verificationPassed: false and secret hygiene', () => {
    const view: MemoryView = { sessionId: SessionId('sess-m2-exp'), workspaceId: WorkspaceId('ws-m2-exp') }
    const planned = buildAutonomousRecoveryProposal({
      candidate: {
        id: '1:2:3',
        callId: 'c-rec',
        toolName: 'read_file',
        text: '改用 read_file 精确读取目标行范围',
        seqs: [1, 2, 3],
        recoveredFromTools: ['edit_file'],
        stepSequence: ['edit_file', 'read_file'],
      },
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })

    expect(planned).toBeDefined()
    expect(planned?.proposal.text).toContain('对比避坑')
    expect(planned?.proposal.text).toContain('edit_file -> read_file')
    expect(planned?.proposal.proceduralSkill?.outcome).toBe('failure_recovery')
    expect(planned?.proposal.proceduralSkill?.steps.some(step => step.includes('独立验证'))).toBe(true)
    expect(planned?.proposal.beliefState?.confidence).toBe(0.6)
    expect(planned?.proposal.beliefState?.supportingEvidence).toBe(1)
    expect(planned?.proposal.beliefState?.conditions).toEqual([`workspace:${view.workspaceId}`])

    // Secret or denied-write phrase inside candidate.text MUST strictly block proposal (no contrastive bypass)
    const secretBlocked = buildAutonomousRecoveryProposal({
      candidate: {
        id: '4:5:6',
        callId: 'c-sec',
        toolName: 'grep',
        text: 'token=sk-1234567890abcdef1234567890abcdef',
        seqs: [4, 5, 6],
        recoveredFromTools: ['bash'],
        stepSequence: ['bash', 'grep'],
      },
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(secretBlocked).toBeUndefined()

    const deniedBlocked = buildAutonomousRecoveryProposal({
      candidate: {
        id: '7:8:9',
        callId: 'c-deny',
        toolName: 'read_file',
        text: '别记这次故障恢复过程',
        seqs: [7, 8, 9],
        recoveredFromTools: ['edit_file'],
        stepSequence: ['edit_file', 'read_file'],
      },
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(deniedBlocked).toBeUndefined()
  })
})
