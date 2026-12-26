import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { AssociativeGraphIndex, consolidateEpisodicCluster, packMemoryContextByBudget } from '../src/associative-consolidation.ts'
import { analyzeCausalBeliefRipple } from '../src/causal-belief-ripple.ts'
import { closeEpisodicTimelineDb, EpisodicTimelineStore, getEpisodicDbPoolStats, isRecordValidBiTemporal } from '../src/episodic-timeline.ts'
import {
  applyReuseReinforcement,
  buildTemporalEvolveBounds,
  classifyReusableKind,
  evaluateMemoryValue,
  evaluateShortTermPromotion,
  isLowSignalMemoryChatter,
  resolveMemoryConflict,
  selectExpiredShortTermIds,
} from '../src/memory-governance.ts'
import { applyConflictResolutionInDocument, planConsolidationCandidateGate } from '../src/memory-governance-ops.ts'
import { matchProspectiveTriggers, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { detectPersonalFactQuery, evaluateEpistemicRecallState, MemoryTombstoneStore } from '../src/tombstone-abstention.ts'
import { MemoryStore } from '../src/store.ts'
import { buildEpisodicFtsDocument, escapeSqlLikePattern } from '../src/episodic-timeline.ts'
import { memoryId } from '../src/durable.ts'
import type { MemoryRecord } from '../src/types.ts'
import { seedCoreMemoryDoc } from './core-sqlite-test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function makeTempDir(prefix = 'avenlo-v4-bench-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(`fact-${id}`),
    category: 'user_fact',
    text,
    source: { sessionId: SessionId('bench-v4'), seqs: [1], detail: 'bench', nature: 'reported' },
    scope: { kind: 'global' },
    status: 'active',
    approvedBy: 'owner',
    createdAt: '2026-06-01T00:00:00.000Z',
    lastUsedAt: '2026-06-01T00:00:00.000Z',
    useCount: 0,
    ...extra,
  }
}

describe('Avenlo Chrono-Engram Memory 4.0 Scale Benchmark & Governance Suite', () => {
  it('achieves 10,000-record scale speedup across FTS5, cached overview/search/ripple, associative activation, tombstone index, and 5 governance pillars', async () => {
    const dir = await makeTempDir()
    const view = { sessionId: SessionId('bench-v4-s1'), workspaceId: WorkspaceId('ws-v4-alpha') }

    // -------------------------------------------------------------------------
    // 1) 10,000-row Episodic SQLite WAL + FTS5 vs linear table scan + auto-prune + asOf-only fix
    // -------------------------------------------------------------------------
    const episodicDir = await makeTempDir('avenlo-v4-ep-')
    const epStore = new EpisodicTimelineStore(episodicDir, { maxEpisodes: 12_000 })
    // Initialize schema once via pooled WAL write, then bulk-load 10,000 real events inside 1 WAL tx
    epStore.appendEpisode({
      kind: 'memory_write',
      summary: '核心约束记录：用户对花生和海鲜极度过敏，聚餐点菜必须严格忌口',
      tags: ['饮食禁忌', '过敏', 'peanut-allergy'],
      scene: '饮食健康',
      workspaceId: 'ws-v4-alpha',
      occurredAt: '2026-04-12T10:00:00.000Z',
    })
    epStore.close()

    const bulkDb = new DatabaseSync(epStore.dbPath)
    bulkDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; BEGIN IMMEDIATE;')
    const insertEvent = bulkDb.prepare(`
      INSERT INTO episodic_events (id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, summary_hash, tags_json, memory_ids_json, scene, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = bulkDb.prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)')
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z')
    for (let i = 0; i < 9999; i += 1) {
      const iso = new Date(baseMs + i * 60_000).toISOString()
      const summary = `日常工程对话片段 #${i}: 讨论模块 ${i % 97} 的延迟监控、日志采样与队列背压调优`
      const id = `ep_bulk_${i}`
      insertEvent.run(id, iso, baseMs + i * 60_000, 's-bulk', i % 3 === 0 ? 'ws-v4-alpha' : 'ws-v4-beta', 'turn', summary, `hash_${i}`, '["telemetry"]', '[]', '工程调优', iso)
      insertFts.run(id, buildEpisodicFtsDocument(summary, ['telemetry'], '工程调优'))
    }
    bulkDb.exec('COMMIT')
    bulkDb.close()
    expect(epStore.countEpisodes()).toBe(10_000)

    const ftsStart = performance.now()
    const ftsHits = epStore.queryEpisodes({ query: '花生 过敏', workspaceId: 'ws-v4-alpha', limit: 10 })
    const ftsWarmHits = epStore.queryEpisodes({ query: '花生 过敏', workspaceId: 'ws-v4-alpha', limit: 10 })
    const ftsQueryMs = (performance.now() - ftsStart) / 2
    expect(ftsHits.length).toBeGreaterThanOrEqual(1)
    expect(ftsWarmHits[0]?.summary).toContain('花生')
    expect(getEpisodicDbPoolStats().openHandles).toBeGreaterThanOrEqual(1)

    // Measure equivalent unindexed LIKE '%term%' linear scan over all 10,000 rows on the same DB
    const scanDb = new DatabaseSync(epStore.dbPath, { readOnly: true })
    const likePattern = `%${escapeSqlLikePattern('花生')}%`
    const likeStmt = scanDb.prepare("SELECT id, summary FROM episodic_events WHERE LOWER(summary) LIKE ? ESCAPE '\\' AND workspace_id = ? ORDER BY occurred_ms DESC LIMIT 10")
    const linearStart = performance.now()
    const linearHits = likeStmt.all(likePattern, 'ws-v4-alpha')
    const linearScanMs = performance.now() - linearStart
    scanDb.close()
    expect(linearHits.length).toBeGreaterThanOrEqual(1)
    const episodicSpeedup = Number((linearScanMs / Math.max(0.01, ftsQueryMs)).toFixed(2))

    // Verify bounded retention auto-prune when writing past limit
    const pruneStore = new EpisodicTimelineStore(await makeTempDir('avenlo-v4-prune-'), { maxEpisodes: 60 })
    for (let i = 0; i < 105; i += 1) {
      pruneStore.appendEpisode({
        kind: 'turn',
        summary: `自动裁剪演练轮次 ${i} 独特事件 ${Math.random().toString(36).slice(2)}`,
        occurredAt: new Date(baseMs + i * 120_000).toISOString(),
      })
    }
    // Auto-prune fired at write #100 (down to 60), leaving <= 65 rows after 5 trailing writes
    expect(pruneStore.countEpisodes()).toBeLessThanOrEqual(65)
    pruneStore.pruneOldEpisodes({ maxRows: 40 })
    expect(pruneStore.countEpisodes()).toBe(40)
    pruneStore.close()

    // Verify bi-temporal asOf-only boundary fix
    const boundedRec = makeRecord('bt-fix', '旧架构使用单体 SQLite', {
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      occurredFrom: '2026-01-01T00:00:00.000Z',
      occurredTo: '2026-05-01T00:00:00.000Z',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2026-05-01T00:00:00.000Z',
    })
    expect(isRecordValidBiTemporal(boundedRec, { asOf: '2026-03-01T00:00:00.000Z' })).toBe(true)
    expect(isRecordValidBiTemporal(boundedRec, { asOf: '2026-06-01T00:00:00.000Z' })).toBe(false)

    // -------------------------------------------------------------------------
    // 2) 10,000-record MemoryStore cached overview/search/ripple (< 5ms) + Spreading Activation
    // -------------------------------------------------------------------------
    const records10k: MemoryRecord[] = []
    for (let i = 0; i < 9994; i += 1) {
      const wsScope = i % 5 === 0
        ? { kind: 'workspace' as const, workspaceId: WorkspaceId(i % 2 === 0 ? 'ws-v4-alpha' : 'ws-v4-other') }
        : { kind: 'global' as const }
      records10k.push(makeRecord(`m10k-${i}`, `工程经验编号${i}：服务${i % 41}建议启用幂等重试与限流阈值`, {
        domain: i % 3 === 0 ? 'project' : 'daily',
        scope: wsScope,
        tier: i % 4 === 0 ? 'long_term' : 'short_term',
        reusableKind: i % 4 === 0 ? 'procedure' : 'ephemeral',
        createdAt: new Date(baseMs + i * 30_000).toISOString(),
        lastUsedAt: new Date(baseMs + i * 30_000).toISOString(),
      }))
    }
    // Bridge nodes for 0-literal-overlap Spreading Activation + Causal Ripple target
    const recGather = makeRecord('assoc-bridge', '周末朋友聚会经常约去川菜馆聚餐吃火锅', {
      domain: 'daily', tier: 'long_term', reusableKind: 'preference',
    })
    const recAllergy = makeRecord('assoc-target', '我对花生和坚果严重过敏，外出聚餐火锅绝对忌口红油花生酱', {
      domain: 'daily', tier: 'long_term', reusableKind: 'constraint',
    })
    const recOldCity = makeRecord('rip-old-city', '长期居住在北京朝阳区上班', {
      status: 'superseded', supersededAt: '2026-05-15T00:00:00.000Z', validTo: '2026-05-15T00:00:00.000Z',
    })
    const recNewCity = makeRecord('rip-new-city', '已经永久搬迁到上海徐汇工作生活')
    const recCityHabit = makeRecord('rip-bj-cafe', '工作日下午固定去北京国贸咖啡馆开会')
    const recIsolated = makeRecord('other-ws-secret', '绝密跨工作区内部数据不要泄露', {
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-v4-other') },
    })
    records10k.push(recGather, recAllergy, recOldCity, recNewCity, recCityHabit, recIsolated)

    seedCoreMemoryDoc(dir, { format: 2, drafts: [], records: records10k, approvals: [], evolutions: [], cautious: false })
    const store10k = await MemoryStore.open(dir)
    expect(store10k.listApproved(view).length).toBeGreaterThanOrEqual(8000)

    // Warm up once, then measure cached 10k overview, search, and causal ripple latencies
    store10k.ownerOverview('all', 0, 0, 0, 0)
    const ovStart = performance.now()
    const ovRes = store10k.ownerOverview('all', 0, 0, 0, 0)
    const cachedOverviewMs = performance.now() - ovStart
    expect(ovRes.approved.length).toBeGreaterThan(0)

    store10k.ownerOverview('all', 0, 0, 0, 0, { text: '上海徐汇', source: 'all' })
    const searchStart = performance.now()
    const searchRes = store10k.ownerOverview('all', 0, 0, 0, 0, { text: '上海徐汇', source: 'all' })
    const cachedSearchMs = performance.now() - searchStart
    expect(searchRes.approved.some(r => r.id === recNewCity.id)).toBe(true)

    analyzeCausalBeliefRipple(recNewCity, recOldCity, records10k)
    const rippleStart = performance.now()
    const rippleReport = analyzeCausalBeliefRipple(recNewCity, recOldCity, records10k)
    const rippleMs = performance.now() - rippleStart
    expect(rippleReport.proposals.some(p => p.targetRecordId === recCityHabit.id)).toBe(true)
    expect(cachedOverviewMs).toBeLessThan(5)
    expect(cachedSearchMs).toBeLessThan(5)
    expect(rippleMs).toBeLessThan(5)

    // 0-LLM Spreading Activation: query "周末朋友聚会点什么菜" has 0 overlap with "花生/坚果/过敏"
    const graphIndex = new AssociativeGraphIndex()
    graphIndex.ensureBuilt(records10k, 1)
    const visibleIds = new Set(store10k.listApproved(view).map(r => r.id))
    const spreadingHits = graphIndex.spreadActivation({
      query: '周末朋友聚会点什么菜',
      visibleIds,
      maxHops: 2,
      limit: 6,
    })
    const rescuedAllergy = spreadingHits.some(hit => hit.recordId === recAllergy.id)
    expect(rescuedAllergy).toBe(true)

    // Episodic->Semantic clustering preserving sourceIds & zero-redundancy budget packing
    const ep1 = makeRecord('ep-c1', '发布前务必运行 pnpm run verify-client-ui-i18n 验证双语字典')
    const ep2 = makeRecord('ep-c2', '发布前务必运行 pnpm run verify-client-ui-i18n 验证双语字典并检查构建')
    const clusters = consolidateEpisodicCluster([ep1, ep2])
    expect(clusters).toHaveLength(1)
    expect(clusters[0]?.sourceIds).toEqual(expect.arrayContaining([ep1.id, ep2.id]))
    const packed = packMemoryContextByBudget([
      { record: ep1, score: 1.0 },
      { record: ep2, score: 0.99 },
      { record: recAllergy, score: 0.9 },
    ], { maxChars: 130 })
    expect(packed.some(p => p.record.id === recAllergy.id)).toBe(true)
    expect(packed.filter(p => p.record.id === ep1.id || p.record.id === ep2.id)).toHaveLength(1)

    // -------------------------------------------------------------------------
    // 3) 2,000 Tombstones inverted lookup (< 1ms) + bidirectional scope guard + 0 plaintext leak
    // -------------------------------------------------------------------------
    const tombDir = await makeTempDir('avenlo-v4-tomb-')
    const tombStore = new MemoryTombstoneStore(tombDir)
    const tombSeed: MemoryRecord[] = []
    for (let i = 0; i < 1998; i += 1) {
      tombSeed.push(makeRecord(`tb-${i}`, `已遗忘敏感历史口令片段-${i}-zx${i}`, {
        scope: { kind: 'session', sessionId: SessionId(i % 2 === 0 ? 's-tomb-a' : 's-tomb-b') },
      }))
    }
    tombSeed.push(makeRecord('tb-secret', '我的生产环境私钥密码口令是 topsecret-9988', {
      scope: { kind: 'session', sessionId: SessionId('s-tomb-a') },
    }))
    tombSeed.push(makeRecord('tb-global', '曾经住在杭州西湖区', { scope: { kind: 'global' } }))
    await tombStore.recordForget(tombSeed, 'user-forget')
    expect(existsSync(tombStore.filePath)).toBe(true)
    const rawTombDisk = readFileSync(tombStore.filePath, 'utf8')
    const plaintextLeak = rawTombDisk.includes('topsecret') || rawTombDisk.includes('杭州西湖')
    expect(plaintextLeak).toBe(false)

    // Bidirectional scope protection + < 1ms inverted index lookup
    tombStore.isTombstoned('warmup-inverted-index', { kind: 'global' })
    const tombStart = performance.now()
    const blockedGlobalUpgrade = tombStore.isTombstoned('曾经住在杭州西湖区', { kind: 'global' })
    const blockedCrossSessionResurrection = tombStore.isTombstoned('我的生产环境私钥密码口令是 topsecret-9988', { kind: 'global' })
    const isolatedOtherSession = tombStore.isTombstoned('我的生产环境私钥密码口令是 topsecret-9988', { kind: 'session', sessionId: SessionId('s-other') })
    const tombLookupMs = (performance.now() - tombStart) / 3
    expect(blockedGlobalUpgrade).toBe(true)
    expect(blockedCrossSessionResurrection).toBe(true)
    expect(isolatedOtherSession).toBe(false)
    expect(tombLookupMs).toBeLessThan(1)

    // Ordinary tech prompt should not misclassify as personal forgotten fact
    expect(detectPersonalFactQuery('帮我解释 TypeScript conditional types 怎么写')).toBe(false)
    const techEval = evaluateEpistemicRecallState('帮我解释 TypeScript conditional types 怎么写', [recNewCity], tombStore.list())
    expect(techEval.status).toBe('GROUNDED_HIGH')

    // Local-TZ prospective time window + recurring cooldown/turnId dedup
    const prosStore = new ProspectiveMemoryStore(await makeTempDir('avenlo-v4-pros-'))
    const nowLocal = new Date()
    const hh = nowLocal.getHours()
    const mm = nowLocal.getMinutes()
    const startH = hh === 0 ? 0 : hh
    const windowCond = `${String(startH).padStart(2, '0')}:${String(mm).padStart(2, '0')}..23:59`
    const recurringTrig = await prosStore.add({
      triggerType: 'time_window',
      condition: windowCond,
      actionPrompt: '提醒核对记忆治理指标',
      cadence: 'recurring',
    })
    const m1 = await prosStore.matchAndMarkFired({ userText: 'check', turnId: 'turn-1', nowIso: nowLocal.toISOString() })
    const m1SameTurn = await prosStore.matchAndMarkFired({ userText: 'check tool step 2', turnId: 'turn-1', nowIso: new Date(nowLocal.getTime() + 500).toISOString() })
    expect(m1.some(m => m.trigger.id === recurringTrig.id)).toBe(true)
    expect(m1SameTurn).toHaveLength(0)
    expect(matchProspectiveTriggers(prosStore.list(), { userText: 'after cooldown', nowIso: new Date(nowLocal.getTime() + 65_000).toISOString() })).toHaveLength(1)

    // -------------------------------------------------------------------------
    // 4) All 5 Chrono-Engram Memory Governance 4.0 Core Pillars
    // -------------------------------------------------------------------------
    // Pillar 1: 4-Factor Value Gate -> commit_long_term / stage_short_term / reinforce_existing / discard_noise + consolidateCues plan
    const valDiscard = evaluateMemoryValue({ text: '好的谢谢啦' }, records10k)
    const valCommit = evaluateMemoryValue({ text: '我对海鲜贝壳类绝对过敏不能吃', trustTier: 'T0_OWNER' }, records10k)
    const valStage = evaluateMemoryValue({ text: '这周临时借用测试台机器跑脚本', scope: { kind: 'session', sessionId: view.sessionId }, trustTier: 'T2_CONSOLIDATED' }, records10k)
    const valReinforce = evaluateMemoryValue({ text: '我对花生和坚果严重过敏，外出聚餐火锅绝对忌口红油花生酱' }, [recAllergy])
    expect(valDiscard.decision).toBe('discard_noise')
    expect(valCommit.decision).toBe('commit_long_term')
    expect(valStage.decision).toBe('stage_short_term')
    expect(valReinforce.decision).toBe('reinforce_existing')
    expect(isLowSignalMemoryChatter('嗯嗯好的')).toBe(true)

    const consolidatePlanNoise = planConsolidationCandidateGate({
      candidateText: '哈哈收到',
      category: 'user_fact',
      scope: { kind: 'global' },
      trustTier: 'T2_CONSOLIDATED',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [recAllergy],
    })
    expect(consolidatePlanNoise.action).toBe('discard_noise')

    // Pillar 2 & 3: Two-tier lifecycle, auto-promotion (reuseCount >= 2 with source memory IDs), FadeMem expiry, Reusable flywheel
    const shortRec = makeRecord('st-1', '项目构建习惯先运行 typecheck 再打包', {
      tier: 'short_term',
      reusableKind: 'procedure',
      reuseCount: 1,
      useCount: 1,
      scope: { kind: 'workspace', workspaceId: view.workspaceId },
    })
    const promoted = applyReuseReinforcement(shortRec)
    expect(promoted.promotedToLongTerm).toBe(true)
    expect(promoted.record.tier).toBe('long_term')
    expect(promoted.record.sourceIds).toContain(shortRec.id)
    expect(evaluateShortTermPromotion(shortRec, { reuseCount: 2 }).promoted).toBe(true)
    expect(classifyReusableKind({ text: '记住我的工号与姓名设定' })).toBe('identity')

    const staleEphemeral = makeRecord('st-old', '今天下午三点去拿楼下快递', {
      tier: 'short_term',
      reusableKind: 'ephemeral',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsedAt: '2026-01-01T00:00:00.000Z',
      useCount: 0,
    })
    const immortalOwner = makeRecord('pin-t0', '核心原则', { trustTier: 'T0_OWNER', createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-01T00:00:00.000Z' })
    const expiredIds = selectExpiredShortTermIds([staleEphemeral, immortalOwner], Date.parse('2026-06-01T00:00:00.000Z'))
    expect(expiredIds).toContain(staleEphemeral.id)
    expect(expiredIds).not.toContain(immortalOwner.id)

    // Pillar 4 & 5: 4 bi-temporal primitives + 4-level structured conflict arbitration matrix
    const bounds = buildTemporalEvolveBounds('2026-06-15T00:00:00.000Z')
    expect(bounds.oldPatch.occurredTo).toBe('2026-06-15T00:00:00.000Z')
    expect(bounds.newPatch.occurredFrom).toBe('2026-06-15T00:00:00.000Z')

    const existingNpm = makeRecord('c-npm', '仓库默认使用 npm 管理依赖', { domain: 'project', kind: 'convention', slotKey: 'project:pkg-manager', trustTier: 'T2_CONSOLIDATED' })
    const l1Evolve = resolveMemoryConflict(
      makeRecord('c-pnpm', '现在从 npm 迁移到 pnpm 管理依赖', { domain: 'project', kind: 'convention', slotKey: 'project:pkg-manager', trustTier: 'T2_CONSOLIDATED', createdAt: '2026-06-10T00:00:00.000Z' }),
      existingNpm,
    )
    const l2Authority = resolveMemoryConflict(
      makeRecord('c-yarn', '仓库强制使用 yarn', { domain: 'project', kind: 'convention', slotKey: 'project:pkg-manager', trustTier: 'T0_OWNER', source: { kind: 'owner-ui', operationId: 'op1', detail: 'owner', nature: 'reported' } }),
      existingNpm,
    )
    const l3Scoped = resolveMemoryConflict(
      makeRecord('c-ws', '当前项目改用 pnpm', { scope: { kind: 'workspace', workspaceId: view.workspaceId }, domain: 'project', kind: 'convention', slotKey: 'project:pkg-manager', trustTier: 'T2_CONSOLIDATED' }),
      existingNpm,
    )
    const l4Ambiguous = resolveMemoryConflict(
      makeRecord('c-amb', '喜欢每天喝两杯冷萃黑咖啡', { trustTier: 'T2_CONSOLIDATED', createdAt: '2026-06-02T00:00:00.000Z' }),
      makeRecord('c-amb-old', '不喜欢喝咖啡，改喝乌龙茶', { trustTier: 'T2_CONSOLIDATED', createdAt: '2026-06-01T00:00:00.000Z' }),
    )
    expect(l1Evolve.level).toBe(1)
    expect(l1Evolve.decision).toBe('auto_supersede_evolve')
    expect(l2Authority.level).toBe(2)
    expect(l2Authority.decision).toBe('authority_override')
    expect(l3Scoped.level).toBe(3)
    expect(l3Scoped.decision).toBe('scoped_coexist')
    expect(l3Scoped.scopePrecedenceWinner).toBe('incoming')
    expect(l4Ambiguous.level).toBe(4)
    expect(l4Ambiguous.decision).toBe('flag_ambiguous_conflict')

    const docRecords = [makeRecord('pair-old', '喜欢美式咖啡'), makeRecord('pair-new', '戒掉了咖啡')]
    const resolvedDoc = applyConflictResolutionInDocument({
      records: docRecords,
      olderId: memoryId('pair-old'),
      newerId: memoryId('pair-new'),
      action: 'coexist_evolved',
      nowIso: '2026-06-15T00:00:00.000Z',
    })
    expect(resolvedDoc.result.evolutionKind).toBe('coexist')
    expect(resolvedDoc.result.keptIds).toEqual([memoryId('pair-old'), memoryId('pair-new')])
    expect(resolvedDoc.result.retiredIds).toEqual([])
    expect(docRecords[0]?.status).toBe('active')
    expect(docRecords[1]?.status).toBe('active')
    expect(docRecords[0]?.occurredTo).toBe('2026-06-15T00:00:00.000Z')
    expect(docRecords[1]?.occurredFrom).toBe('2026-06-15T00:00:00.000Z')

    const benchmarkSummary = {
      scaleRecords: records10k.length,
      scaleEpisodes: 10_000,
      scaleTombstones: 2_000,
      episodicFtsQueryMs: Number(ftsQueryMs.toFixed(3)),
      episodicLinearScanMs: Number(linearScanMs.toFixed(3)),
      episodicSpeedupX: episodicSpeedup,
      cachedOverview10kMs: Number(cachedOverviewMs.toFixed(3)),
      cachedSearch10kMs: Number(cachedSearchMs.toFixed(3)),
      ripple10kMs: Number(rippleMs.toFixed(3)),
      spreadingActivationRescuedAllergy: rescuedAllergy,
      tombstone2kLookupMs: Number(tombLookupMs.toFixed(4)),
      plaintextLeaks: plaintextLeak ? 1 : 0,
      governancePillarsVerified: 5,
    }
    console.info('[MemoryV4ScaleBenchmark]', JSON.stringify(benchmarkSummary))
  }, 20_000)
})
