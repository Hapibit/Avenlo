import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import type { ResolvedMemoryEmbedding } from '../src/embedding.ts'
import {
  LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD,
  LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD,
  resolvePreStepAbstainScore,
  shouldRunPreStepRecall,
} from '../src/index-prestep-helpers.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { closeAllRuntimeDbs, closeRuntimeDb } from '../src/runtime-db.ts'
import { SemanticIndex } from '../src/semantic.ts'
import { MemoryStore } from '../src/store.ts'
import { rankAndFormatAsyncRecalledContextDetailed } from '../src/store-context.ts'
import { MemoryRecallEngine } from '../src/store-recall.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import { evaluateEpistemicRecallState } from '../src/tombstone-abstention.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllRuntimeDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function makeTempDir(prefix: string): Promise<string> {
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

function makeRecord(id: string, text: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const recId = memoryId(id)
  return {
    id: recId,
    factId: recId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: SessionId('seed-sess'), seqs: [1], detail: 'seed', nature: 'reported' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
  }
}

describe('OPT-R10-P3: Hybrid LOW_EVIDENCE_ABSTAIN, Filler Pre-Recall Guard & Active Belief Multiplier', () => {
  it('preserves unnormalized lexical & semantic evidence in async hybrid recall so baseFactor=0.5 never defeats LOW_EVIDENCE_ABSTAIN', async () => {
    const sid = SessionId('sess-hybrid-abstain')
    const weakRec = makeRecord('weak-plant', '平时偶尔会在阳台上养几盆多肉植物')

    // 1. Direct formatter check: weak lexical (0.4 < 1.2) + weak semantic (0.32 < 0.45) despite normalized topScore ~0.5
    const weakFormatted = rankAndFormatAsyncRecalledContextDetailed({
      records: [weakRec],
      recordScores: new Map([[weakRec.id, 0.0164]]),
      rawLexicalScores: new Map([[weakRec.id, 0.4]]),
      semanticScores: new Map([[weakRec.id, 0.32]]),
      preferences: [],
      sessionId: sid,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      maxHits: 3,
      budget: 2048,
      now: Date.parse('2026-12-02T00:00:00.000Z'),
    })
    expect(weakFormatted.ids).toEqual([weakRec.id])
    expect(weakFormatted.topScore).toBeGreaterThan(0.25)
    expect(weakFormatted.topRawLexicalScore).toBe(0.4)
    expect(weakFormatted.topSemanticScore).toBe(0.32)

    const weakGate = resolvePreStepAbstainScore(weakFormatted)
    expect(weakGate.topHitScore).toBeDefined()
    expect(weakGate.minHitScore).toBeDefined()
    expect((weakGate.topHitScore ?? 99) < (weakGate.minHitScore ?? 0)).toBe(true)
    const weakEpistemic = evaluateEpistemicRecallState('你还记得我住在哪个城市吗？', [weakRec], [], weakGate)
    expect(weakEpistemic.status).toBe('LOW_EVIDENCE_ABSTAIN')

    // 2. Direct formatter check with recordScores-only weak score (0.35 < 1.2) also triggers LOW_EVIDENCE_ABSTAIN
    const recordScoreOnlyWeak = rankAndFormatAsyncRecalledContextDetailed({
      records: [weakRec],
      recordScores: new Map([[weakRec.id, 0.35]]),
      preferences: [],
      sessionId: sid,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      maxHits: 3,
      budget: 2048,
      now: Date.parse('2026-12-02T00:00:00.000Z'),
    })
    expect(recordScoreOnlyWeak.topRawLexicalScore).toBe(0.35)
    const recordOnlyEpistemic = evaluateEpistemicRecallState(
      '你还记得我住在哪个城市吗？',
      [weakRec],
      [],
      resolvePreStepAbstainScore(recordScoreOnlyWeak),
    )
    expect(recordOnlyEpistemic.status).toBe('LOW_EVIDENCE_ABSTAIN')

    // 3. Strong semantic hit (0.78 >= 0.45) with zero lexical overlap remains GROUNDED_HIGH
    const strongSemanticFormatted = rankAndFormatAsyncRecalledContextDetailed({
      records: [weakRec],
      recordScores: new Map([[weakRec.id, 0.0164]]),
      rawLexicalScores: new Map(),
      semanticScores: new Map([[weakRec.id, 0.78]]),
      preferences: [],
      sessionId: sid,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      maxHits: 3,
      budget: 2048,
      now: Date.parse('2026-12-02T00:00:00.000Z'),
    })
    expect(strongSemanticFormatted.topRawLexicalScore).toBe(0)
    expect(strongSemanticFormatted.topSemanticScore).toBe(0.78)
    const strongSemGate = resolvePreStepAbstainScore(strongSemanticFormatted)
    expect(strongSemGate).toEqual({ topHitScore: 0.78, minHitScore: LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD })
    expect(evaluateEpistemicRecallState('你还记得我住在哪个城市吗？', [weakRec], [], strongSemGate).status).toBe('GROUNDED_HIGH')

    // 4. End-to-end MemoryStore hybrid recall path with real SemanticIndex:
    //    - Weak cosine (0.32 > 0.25 noise floor, < 0.45 abstain floor) + zero lexical -> abstains
    //    - Strong cosine (0.86 >= 0.45) + zero lexical -> passes as GROUNDED_HIGH
    const dir = await makeTempDir('avenlo-opt-r10-hybrid-abstain-')
    const weakVec = [0.32, Math.sqrt(1 - 0.32 * 0.32)]
    const strongVec = [0.86, Math.sqrt(1 - 0.86 * 0.86)]
    const queryVec = [1, 0]

    const localEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'fp-hybrid-abstain-test',
      embedBatch: async texts => texts.map((text) => {
        if (text.includes('多肉植物')) return weakVec
        if (text.includes('杭州')) return strongVec
        return queryVec
      }),
    }

    const store = await MemoryStore.open(dir, {}, undefined, undefined, undefined, () => localEmbedding)
    cleanups.push(async () => { store.close() })
    const view: MemoryView = { sessionId: sid }
    const seedView: MemoryView = { sessionId: SessionId('prior-abstain-seed') }

    const seededWeak = (await store.remember({
      category: 'user_fact',
      text: '平时偶尔会在阳台上养几盆多肉植物',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('prior-abstain-seed'), seqs: [1], detail: 'plant', nature: 'reported' },
    }, seedView)).record
    if (seededWeak === undefined) throw new Error('expected seededWeak record')

    await store.warmVectorsAsync(new AbortController().signal, 16)
    const weakAsync = await store.renderRecalledContextAsyncDetailed(
      sid,
      new Set(),
      '你还记得我住在哪个城市吗？',
      view,
      undefined,
      3,
      undefined,
      undefined,
      undefined,
      new Set(),
    )
    expect(weakAsync.ids).toEqual([seededWeak.id])
    expect(weakAsync.topScore).toBeGreaterThan(0.2)
    expect(weakAsync.topRawLexicalScore).toBeLessThan(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD)
    expect(weakAsync.topSemanticScore).toBeDefined()
    expect(weakAsync.topSemanticScore ?? 1).toBeGreaterThan(0.25)
    expect(weakAsync.topSemanticScore ?? 1).toBeLessThan(LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD)

    const e2eWeakEpistemic = evaluateEpistemicRecallState(
      '你还记得我住在哪个城市吗？',
      [seededWeak],
      [],
      resolvePreStepAbstainScore(weakAsync),
    )
    expect(e2eWeakEpistemic.status).toBe('LOW_EVIDENCE_ABSTAIN')

    // Now add a strong paraphrase semantic hit (cosine 0.86, zero lexical overlap with both records)
    const seededStrong = (await store.remember({
      category: 'user_fact',
      text: '现居杭州西湖区',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('prior-abstain-seed'), seqs: [2], detail: 'home', nature: 'reported' },
    }, seedView)).record
    if (seededStrong === undefined) throw new Error('expected seededStrong record')

    await store.warmVectorsAsync(new AbortController().signal, 16)
    const strongAsync = await store.renderRecalledContextAsyncDetailed(
      sid,
      new Set(),
      '我目前常驻哪座大都市呢？',
      view,
      undefined,
      3,
      undefined,
      undefined,
      undefined,
      new Set(),
    )
    expect(strongAsync.ids[0]).toBe(seededStrong.id)
    expect(strongAsync.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.8)
    const e2eStrongEpistemic = evaluateEpistemicRecallState(
      '我目前常驻哪座大都市呢？',
      [seededStrong],
      [],
      resolvePreStepAbstainScore(strongAsync),
    )
    expect(e2eStrongEpistemic.status).toBe('GROUNDED_HIGH')
  })

  it('keeps queryVectorCache LRU synchronized with SemanticIndex.queryCache so reused Q0 after >128 distinct queries retains semantic evidence', async () => {
    const dir = await makeTempDir('avenlo-opt-r10-lru-sync-')
    const sid = SessionId('sess-lru-sync')
    const view: MemoryView = { sessionId: sid }
    const seedView: MemoryView = { sessionId: SessionId('seed-lru-sync') }
    const strongVec = [0.86, Math.sqrt(1 - 0.86 * 0.86)]
    const queryVec = [1, 0]
    const q0 = '我目前常驻哪座大都市呢？'
    let q0EmbedCount = 0

    const localEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'fp-lru-sync-test',
      embedBatch: async texts => texts.map((text) => {
        if (text.includes('杭州')) return strongVec
        if (text.trim() === q0) q0EmbedCount += 1
        return queryVec
      }),
    }

    const store = await MemoryStore.open(dir, {}, undefined, undefined, undefined, () => localEmbedding)
    cleanups.push(async () => { store.close() })

    const seededStrong = (await store.remember({
      category: 'user_fact',
      text: '现居杭州西湖区',
      scope: { kind: 'global' },
      source: { sessionId: seedView.sessionId, seqs: [1], detail: 'home', nature: 'reported' },
    }, seedView)).record
    if (seededStrong === undefined) throw new Error('expected seededStrong record')

    await store.warmVectorsAsync(new AbortController().signal, 16)

    const initialQ0 = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), q0, view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(q0EmbedCount).toBe(1)
    expect(initialQ0.ids[0]).toBe(seededStrong.id)
    expect(initialQ0.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.8)

    for (let i = 1; i <= 100; i += 1) {
      await store.renderRecalledContextAsyncDetailed(
        sid, new Set(), `第${String(i)}次无关行程询问`, view, undefined, 3, undefined, undefined, undefined, new Set(),
      )
    }

    // Reuse Q0 before hitting 128 entries: both SemanticIndex.queryCache and queryVectorCache must refresh Q0 recency.
    const midQ0 = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), q0, view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(q0EmbedCount).toBe(1)
    expect(midQ0.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.8)

    for (let i = 101; i <= 140; i += 1) {
      await store.renderRecalledContextAsyncDetailed(
        sid, new Set(), `第${String(i)}次无关行程询问`, view, undefined, 3, undefined, undefined, undefined, new Set(),
      )
    }

    // After >128 distinct queries since initial Q0 insert, Q0 is still hot in both LRU caches and must not falsely abstain.
    const postEvictionQ0 = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), q0, view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(q0EmbedCount).toBe(1)
    expect(postEvictionQ0.ids[0]).toBe(seededStrong.id)
    expect(postEvictionQ0.topSemanticScore).toBeDefined()
    expect(postEvictionQ0.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.8)
    const epistemic = evaluateEpistemicRecallState(
      q0,
      [seededStrong],
      [],
      resolvePreStepAbstainScore(postEvictionQ0),
    )
    expect(epistemic.status).toBe('GROUNDED_HIGH')
  })

  it('skips sycophantic and gratitude filler replies in shouldRunPreStepRecall without blocking real queries', () => {
    const fillers = [
      '明白',
      '明白了！',
      'got it',
      'Got it.',
      'thanks a lot',
      'Thanks a lot!',
      'thank you so much',
      '收到，谢谢',
      '收到，谢谢啦！',
      'Got it, thanks a lot!',
      'no problem',
      'sounds good',
      '别客气',
      '了解',
      'ok',
    ]
    for (const filler of fillers) {
      expect(shouldRunPreStepRecall('full', filler), `expected filler "${filler}" to skip pre-step recall`).toBe(false)
    }

    const realQueries = [
      '请帮我检查部署脚本配置',
      '我去年住在哪里？',
      '用Go',
      '忌辣',
      '谢谢你帮我查一下我上次的 PostgreSQL 连接池配置',
      '明白，现在请排查一下 Redis 分布式锁续期失败的问题',
    ]
    for (const query of realQueries) {
      expect(shouldRunPreStepRecall('full', query), `expected real query "${query}" to run pre-step recall`).toBe(true)
    }

    expect(shouldRunPreStepRecall('incognito', '请帮我检查部署脚本配置')).toBe(false)
    expect(shouldRunPreStepRecall('full', '')).toBe(false)
  })

  it('demotes refuted belief records below unrefuted peers in active store.recall() and store.search() (lexical & hybrid)', async () => {
    const dir = await makeTempDir('avenlo-opt-r10-belief-recall-')
    const wsId = WorkspaceId('ws-belief-active')
    const sid = SessionId('sess-belief-active')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    // 1. Active store.recall() & store.search() with real 1-hop causal belief ripple refutation (utilityScore stays 0!)
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const oldDiet = (await store.remember({
      category: 'user_fact',
      text: '平时爱吃花生日料和坚果甜点',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [1], detail: 'diet-v1', nature: 'reported' },
    }, view)).record
    if (oldDiet === undefined) throw new Error('expected oldDiet')

    const unrefutedPeer = (await store.remember({
      category: 'user_fact',
      text: '每周五聚餐常点招牌海鲜拌面套餐',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [2], detail: 'peer-healthy', nature: 'reported' },
    }, view)).record
    const dependentRefuted = (await store.remember({
      category: 'user_fact',
      text: '每周五聚餐常点招牌花生酱拌面套餐',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [3], detail: 'peer-dependent', nature: 'reported' },
    }, view)).record
    if (unrefutedPeer === undefined || dependentRefuted === undefined) throw new Error('expected peer records')

    // Supersede oldDiet -> triggers 1-hop causal belief ripple refutation on dependentRefuted (active status, utilityScore=0)
    await store.correct({
      category: 'user_fact',
      text: '新查出对花生严重过敏',
      replaces: oldDiet.id,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [4], detail: 'diet-allergy', nature: 'reported' },
    }, view)

    // Verify utility scores are identical (0) so ONLY beliefMultiplierOf separates them
    expect(store.utilityScoreOf(unrefutedPeer.id)).toBe(0)
    expect(store.utilityScoreOf(dependentRefuted.id)).toBe(0)

    const activeRecall = await store.recall('每周五聚餐常点招牌拌面套餐', view, undefined, 5)
    const recallIdxHealthy = activeRecall.findIndex(r => r.id === unrefutedPeer.id)
    const recallIdxRefuted = activeRecall.findIndex(r => r.id === dependentRefuted.id)
    expect(recallIdxHealthy).toBeGreaterThanOrEqual(0)
    expect(recallIdxRefuted).toBeGreaterThanOrEqual(0)
    expect(recallIdxHealthy).toBeLessThan(recallIdxRefuted)

    const activeSearch = store.search('每周五聚餐常点招牌拌面套餐', undefined, 5, view)
    const searchIdxHealthy = activeSearch.findIndex(r => r.id === unrefutedPeer.id)
    const searchIdxRefuted = activeSearch.findIndex(r => r.id === dependentRefuted.id)
    expect(searchIdxHealthy).toBeGreaterThanOrEqual(0)
    expect(searchIdxRefuted).toBeGreaterThanOrEqual(0)
    expect(searchIdxHealthy).toBeLessThan(searchIdxRefuted)

    // 2. Hybrid local-embedding selectHybridRecallCandidates also applies beliefMultiplierOf().
    //    Give refutedRec a slight lexical/recency edge and equal vectors -> belief refutation flips it below healthyRec.
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const semanticIndex = new SemanticIndex()
    const hybridRefuted = makeRecord('hyb-refuted', '分布式缓存预热方案：启动时批量加载热点键并设置随机过期抖动', {
      createdAt: '2026-12-05T00:00:00.000Z',
      lastUsedAt: '2026-12-05T00:00:00.000Z',
    })
    const hybridHealthy = makeRecord('hyb-healthy', '分布式缓存预热方案：启动时批量加载热点键并设置随机过期抖动策略', {
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-01T00:00:00.000Z',
    })
    usageTracker.recordBeliefUpdate(hybridRefuted.id, 'refute', { weight: 4 })
    expect(usageTracker.beliefMultiplierOf(hybridRefuted)).toBeLessThan(0.85)
    expect(usageTracker.beliefMultiplierOf(hybridHealthy)).toBe(1)

    const doc: MemoryDocument = {
      format: 2,
      cautious: false,
      records: [hybridRefuted, hybridHealthy],
      drafts: [],
      approvals: [],
      evolutions: [],
    }
    const prefs = emptyPreferences()
    const hybridEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'fp-belief-hybrid',
      embedBatch: async texts => texts.map(() => [1, 0]),
    }

    const selection = await engine.selectHybridRecallCandidates({
      snapshotDoc: doc,
      snapshotPrefs: prefs,
      query: '分布式缓存预热方案 热点键 随机过期抖动',
      resolvedView: { sessionId: sid },
      limit: 5,
      readOnly: false,
      resolvedEmbedding: hybridEmbedding,
      semanticIndex,
      usageTracker,
      liveMemories: () => doc,
      livePreferences: () => prefs,
      contentGeneration: () => 1,
      prefsGeneration: () => 1,
      getLiveRecord: id => doc.records.find(r => r.id === id),
    })
    expect(selection.mode).toBe('hybrid')
    expect(selection.selectedIds[0]).toBe(hybridHealthy.id)
    expect(selection.selectedIds[1]).toBe(hybridRefuted.id)
  })

  it('propagates direct hybrid evidence without collision from concurrent filtered recall() or intervening onContentChanged()', async () => {
    const sid = SessionId('sess-direct-evidence')
    const view: MemoryView = { sessionId: sid }
    const strongRec = makeRecord('direct-strong', '现居杭州西湖区', { category: 'user_fact' })
    const ruleRec = makeRecord('direct-rule', '上线前必须检查构建产物校验清单', { category: 'shared_experience' })
    const doc: MemoryDocument = {
      format: 2,
      cautious: false,
      records: [strongRec, ruleRec],
      drafts: [],
      approvals: [],
      evolutions: [],
    }
    const prefs = emptyPreferences()
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const semanticIndex = new SemanticIndex()
    const query = '我目前常驻哪座大都市呢？'

    const strongVec = [0.88, Math.sqrt(1 - 0.88 * 0.88)]
    const weakVec = [0.28, Math.sqrt(1 - 0.28 * 0.28)]
    const queryVec = [1, 0]
    const localEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'fp-direct-evidence',
      embedBatch: async texts => texts.map((text) => {
        if (text.includes('杭州')) return strongVec
        if (text.includes('构建产物')) return weakVec
        return queryVec
      }),
    }

    const byId = new Map(doc.records.map(r => [r.id, r]))
    let capturedSelectionMode: string | undefined
    let capturedSelectionSemantic: number | undefined

    // Case 1: Concurrent filtered recall(category='shared_experience') + intervening onContentChanged()
    // right after selectHybridRecallCandidates finishes and before renderRecalledContextAsyncDetailed formats.
    const formattedAfterRace = await engine.renderRecalledContextAsyncDetailed({
      sessionId: sid,
      visible: new Set(),
      query,
      view,
      maxBytesCap: 2048,
      limit: 3,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      onFallbackError: (err) => { throw err },
      renderLexicalFallback: () => ({ text: '', ids: [] }),
      recallReadOnly: async (cleaned, candidateLimit, combinedSignal) => {
        const selection = await engine.selectHybridRecallCandidates({
          snapshotDoc: doc,
          snapshotPrefs: prefs,
          query: cleaned,
          resolvedView: view,
          limit: candidateLimit,
          readOnly: false,
          signal: combinedSignal,
          resolvedEmbedding: localEmbedding,
          semanticIndex,
          usageTracker,
          liveMemories: () => doc,
          livePreferences: () => prefs,
          contentGeneration: () => 1,
          prefsGeneration: () => 1,
          getLiveRecord: id => byId.get(id),
        })
        capturedSelectionMode = selection.mode
        capturedSelectionSemantic = selection.semanticScores?.get(strongRec.id)

        // Simulate a concurrent filtered recall with the exact same (view, query) and an intervening write invalidation.
        await engine.selectHybridRecallCandidates({
          snapshotDoc: doc,
          snapshotPrefs: prefs,
          query: cleaned,
          resolvedView: view,
          category: 'shared_experience',
          limit: candidateLimit,
          readOnly: false,
          resolvedEmbedding: localEmbedding,
          semanticIndex,
          usageTracker,
          liveMemories: () => doc,
          livePreferences: () => prefs,
          contentGeneration: () => 1,
          prefsGeneration: () => 1,
          getLiveRecord: id => byId.get(id),
        })
        engine.onContentChanged(doc)

        const records = selection.selectedIds.flatMap((id) => {
          const rec = byId.get(id)
          return rec === undefined ? [] : [rec]
        })
        return {
          mode: selection.mode,
          records,
          embedded: selection.embedded,
          missing: selection.missing,
          complete: selection.complete,
        }
      },
    })

    expect(capturedSelectionMode).toBe('hybrid')
    expect(capturedSelectionSemantic ?? 0).toBeGreaterThanOrEqual(0.85)
    expect(formattedAfterRace.ids[0]).toBe(strongRec.id)
    expect(formattedAfterRace.topRawLexicalScore).toBe(0)
    expect(formattedAfterRace.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.85)
    expect(
      evaluateEpistemicRecallState(query, [strongRec], [], resolvePreStepAbstainScore(formattedAfterRace)).status,
    ).toBe('GROUNDED_HIGH')

    // Case 2: Pre-populated RRF score fallback (~0.016) without direct rawLexicalScores must NEVER overwrite topRawLexicalScore.
    const rrfSelection = await engine.selectHybridRecallCandidates({
      snapshotDoc: doc,
      snapshotPrefs: prefs,
      query,
      resolvedView: view,
      limit: 3,
      readOnly: false,
      resolvedEmbedding: localEmbedding,
      semanticIndex,
      usageTracker,
      liveMemories: () => doc,
      livePreferences: () => prefs,
      contentGeneration: () => 2,
      prefsGeneration: () => 1,
      getLiveRecord: id => byId.get(id),
    })
    const mockedFallback = await engine.renderRecalledContextAsyncDetailed({
      sessionId: sid,
      visible: new Set(),
      query,
      view,
      maxBytesCap: 2048,
      limit: 3,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      onFallbackError: (err) => { throw err },
      renderLexicalFallback: () => ({ text: '', ids: [] }),
      recallReadOnly: async () => ({
        mode: rrfSelection.mode,
        records: [strongRec],
        embedded: rrfSelection.embedded,
        missing: rrfSelection.missing,
        complete: rrfSelection.complete,
      }),
    })
    expect(mockedFallback.ids).toEqual([strongRec.id])
    expect(mockedFallback.topRawLexicalScore).toBeUndefined()
    expect(
      evaluateEpistemicRecallState(query, [strongRec], [], resolvePreStepAbstainScore(mockedFallback)).status,
    ).toBe('GROUNDED_HIGH')

    // Case 3: End-to-end MemoryStore race: concurrent filtered store.recall() + intervening store.remember() write.
    const dir = await makeTempDir('avenlo-direct-evidence-race-')
    let releaseQueryBarrier: (() => void) | undefined
    const queryBarrier = new Promise<void>((res) => { releaseQueryBarrier = res })
    let queryCalls = 0
    const gatedEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'fp-direct-evidence-store',
      embedBatch: async (texts) => {
        if (texts.some(t => t.includes('大都市'))) {
          queryCalls += 1
          if (queryCalls === 1) await queryBarrier
        }
        return texts.map((text) => {
          if (text.includes('杭州')) return strongVec
          if (text.includes('构建产物')) return weakVec
          return queryVec
        })
      },
    }
    const store = await MemoryStore.open(dir, {}, undefined, undefined, undefined, () => gatedEmbedding)
    cleanups.push(async () => { store.close() })
    const seedView: MemoryView = { sessionId: SessionId('seed-direct-race') }
    const seededStrong = (await store.remember({
      category: 'user_fact',
      text: '现居杭州西湖区',
      scope: { kind: 'global' },
      source: { sessionId: seedView.sessionId, seqs: [1], detail: 'city', nature: 'reported' },
    }, seedView)).record
    await store.remember({
      category: 'shared_experience',
      text: '上线前必须检查构建产物校验清单',
      scope: { kind: 'global' },
      source: { sessionId: seedView.sessionId, seqs: [2], detail: 'rule', nature: 'reported' },
    }, seedView)
    if (seededStrong === undefined) throw new Error('expected seededStrong')
    await store.warmVectorsAsync(new AbortController().signal, 16)

    const asyncRenderPromise = store.renderRecalledContextAsyncDetailed(
      sid, new Set(), query, view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    const filteredRecallPromise = store.recall(query, view, 'shared_experience', 3)
    const writePromise = store.remember({
      category: 'shared_experience',
      text: '并发写入触发 onContentChanged 缓存失效',
      scope: { kind: 'global' },
      source: { sessionId: seedView.sessionId, seqs: [3], detail: 'concurrent-write', nature: 'reported' },
    }, seedView)
    releaseQueryBarrier?.()
    const [storeRecalled] = await Promise.all([asyncRenderPromise, filteredRecallPromise, writePromise])
    expect(storeRecalled.ids[0]).toBe(seededStrong.id)
    expect(storeRecalled.topRawLexicalScore).toBe(0)
    expect(storeRecalled.topSemanticScore ?? 0).toBeGreaterThanOrEqual(0.85)
    expect(
      evaluateEpistemicRecallState(query, [seededStrong], [], resolvePreStepAbstainScore(storeRecalled)).status,
    ).toBe('GROUNDED_HIGH')
  })

  it('validates cloud historical isCurrent against live index instead of stale snapshot visibleById', async () => {
    const sid = SessionId('sess-cloud-historical-live')
    const view: MemoryView = { sessionId: sid }
    const query = '去年我住在哪里？'

    const deletedHistorical = makeRecord('hist-deleted', '去年住在成都高新区', {
      status: 'superseded',
      supersededAt: '2026-06-01T00:00:00.000Z',
    })
    const revisedHistorical = makeRecord('hist-revised', '去年冬天住在苏州园区', {
      status: 'superseded',
      supersededAt: '2026-06-01T00:00:00.000Z',
    })
    const stableHistorical = makeRecord('hist-stable', '去年夏天住在南京鼓楼区', {
      status: 'superseded',
      supersededAt: '2026-06-01T00:00:00.000Z',
    })
    const activeCurrent = makeRecord('active-now', '现在住在上海浦东新区')

    const snapshotDoc: MemoryDocument = {
      format: 2,
      cautious: false,
      records: [deletedHistorical, revisedHistorical, stableHistorical, activeCurrent],
      drafts: [],
      approvals: [],
      evolutions: [],
    }
    let liveDoc: MemoryDocument = snapshotDoc
    const prefs = emptyPreferences()
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const semanticIndex = new SemanticIndex()

    const cloudEmbedding: ResolvedMemoryEmbedding = {
      mode: 'bailian',
      region: 'beijing',
      fingerprint: 'fp-cloud-historical-live',
      hasAnyAuthorizedScope: true,
      isScopeAuthorized: () => true,
      embedBatch: async (texts, _scopes, purpose) => {
        if (purpose === 'candidates') {
          // Mutate live memories mid-flight while cloud candidate embeddings are in flight:
          // - deletedHistorical is deleted in live index
          // - revisedHistorical has updated text (revision mismatch)
          // - stableHistorical remains superseded with matching revision
          liveDoc = {
            ...snapshotDoc,
            records: [
              { ...deletedHistorical, status: 'deleted' },
              { ...revisedHistorical, text: '去年冬天改住无锡滨湖区' },
              stableHistorical,
              activeCurrent,
            ],
          }
        }
        return texts.map((text) => {
          if (text.includes('成都') || text.includes('苏州') || text.includes('南京')) return [0.95, Math.sqrt(1 - 0.95 * 0.95)]
          if (text.includes('上海')) return [0.5, Math.sqrt(1 - 0.5 * 0.5)]
          return [1, 0]
        })
      },
    }

    const selection = await engine.selectHybridRecallCandidates({
      snapshotDoc,
      snapshotPrefs: prefs,
      query,
      resolvedView: view,
      limit: 5,
      readOnly: false,
      resolvedEmbedding: cloudEmbedding,
      semanticIndex,
      usageTracker,
      liveMemories: () => liveDoc,
      livePreferences: () => prefs,
      contentGeneration: () => 1,
      prefsGeneration: () => 1,
      getLiveRecord: (id) => {
        const found = liveDoc.records.find(r => r.id === id)
        return found?.status === 'active' ? found : undefined
      },
    })

    expect(selection.mode).toBe('hybrid')
    expect(selection.embedded).toBe(2)
    expect(selection.selectedIds).toContain(stableHistorical.id)
    expect(selection.selectedIds).toContain(activeCurrent.id)
    expect(selection.selectedIds).not.toContain(deletedHistorical.id)
    expect(selection.selectedIds).not.toContain(revisedHistorical.id)
  })
})
