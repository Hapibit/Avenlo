import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import {
  analyzeCausalBeliefRipple,
  applyCausalRipplesToBeliefs,
  detectCausalBeliefRipples,
  type CausalRippleBeliefRecorder,
} from '../src/causal-belief-ripple.ts'
import { openCoreDb } from '../src/core-db.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import {
  closeEpisodicTimelineDb,
  computeEpisodicEntityKeyHashes,
  EpisodicTimelineStore,
  isRecordValidBiTemporal as isBiTemporalFromTimeline,
} from '../src/episodic-timeline.ts'
import { normalizeFactSlotKey } from '../src/fsrs.ts'
import * as memoryPlugin from '../src/index.ts'
import {
  applyConflictResolutionInDocument,
  planConsolidationCandidateGate,
  requiresConsolidationConflictDraft,
} from '../src/memory-governance-ops.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { closeRuntimeDb, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { SemanticIndex } from '../src/semantic.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryRecallEngine, rerankProceduralCandidatesWithQValue } from '../src/store-recall.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryBeliefState, MemoryId, MemoryRecord } from '../src/types.ts'
import {
  evaluateBiTemporalValidity,
  hasHistoricalTimeCue,
  isRecordValidAtTime,
  isRecordValidBiTemporal,
  memoryValidity,
} from '../src/validity.ts'
import {
  buildTargetScopedWriteGate,
  captureWriteGateSnapshot,
  checkWriteGateSync,
  computeSlotRevs,
  validateWriteGateSnapshot,
  WriteGateStaleError,
} from '../src/write-gate.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

class RecordingReplyAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '你去年住在杭州。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '你去年住在杭州。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function makeTempDir(prefix = 'avenlo-opt-r4-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeEpisodicTimelineDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text,
    source: { sessionId: SessionId('opt-r4'), seqs: [1], detail: 'test', nature: 'reported' },
    scope: { kind: 'global' },
    status: 'active',
    approvedBy: 'owner',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    ...extra,
  }
}

describe('Opt Round 4: Bi-Temporal Validity Gate, Consolidation OCC, Causal Ripple & Tombstone Purge', () => {
  it('preserves transaction-only isRecordValidAtTime (P0-5 coexist_evolved) while gating closed ghost facts bi-temporally', () => {
    const nowIso = '2026-08-01T00:00:00.000Z'
    const nowMs = Date.parse(nowIso)

    // coexist_evolved closes occurredTo while leaving status='active' and validTo=undefined
    const olderCoexist = makeRecord('co-old', '习惯早起喝黑咖啡提神', {
      status: 'active',
      createdAt: '2025-01-01T00:00:00.000Z',
      occurredFrom: '2025-01-01T00:00:00.000Z',
      occurredTo: '2026-06-15T00:00:00.000Z',
      validFrom: '2025-01-01T00:00:00.000Z',
    })
    const newerCoexist = makeRecord('co-new', '今年体检后改喝温热乌龙茶养胃', {
      status: 'active',
      createdAt: '2026-06-15T00:00:00.000Z',
      occurredFrom: '2026-06-15T00:00:00.000Z',
      validFrom: '2026-06-15T00:00:00.000Z',
    })

    // C2 backward-compat contract: isRecordValidAtTime checks transaction validity ONLY
    expect(isRecordValidAtTime(olderCoexist, nowMs)).toBe(true)
    expect(isRecordValidAtTime(newerCoexist, nowMs)).toBe(true)

    // Default bi-temporal validity enforces BOTH transaction & event intervals -> excludes closed ghost fact
    expect(isRecordValidBiTemporal(olderCoexist, {}, nowIso)).toBe(false)
    expect(isRecordValidBiTemporal(newerCoexist, {}, nowIso)).toBe(true)
    expect(isBiTemporalFromTimeline(olderCoexist, {}, nowIso)).toBe(false)
    expect(isRecordValidBiTemporal(olderCoexist, { queryText: '我现在早上喝什么？' }, nowIso)).toBe(false)

    // Explicit eventAt admits historical fact during its real-world interval and tags isHistorical
    const atPast = evaluateBiTemporalValidity(olderCoexist, { eventAt: '2026-03-01T00:00:00.000Z' }, nowIso)
    expect(atPast).toEqual({ valid: true, isHistorical: true })
    expect(isRecordValidBiTemporal(newerCoexist, { eventAt: '2026-03-01T00:00:00.000Z' }, nowIso)).toBe(false)

    // Historical query cue admits closed fact with isHistorical: true for [historical] tagging
    const byZhCue = evaluateBiTemporalValidity(olderCoexist, { queryText: '以前我早上喝什么？' }, nowIso)
    expect(byZhCue).toEqual({ valid: true, isHistorical: true })
    const byEnCue = evaluateBiTemporalValidity(olderCoexist, { queryText: 'What did I drink last year?' }, nowIso)
    expect(byEnCue).toEqual({ valid: true, isHistorical: true })

    // Deleted / invalidated records NEVER resurrect even under historical cues
    const deletedGhost = makeRecord('del-1', '已遗忘的旧习惯', {
      status: 'deleted',
      occurredTo: '2026-06-01T00:00:00.000Z',
    })
    expect(isRecordValidBiTemporal(deletedGhost, { queryText: '以前我有什么习惯' }, nowIso)).toBe(false)
    expect(isRecordValidBiTemporal(deletedGhost, { eventAt: '2026-03-01T00:00:00.000Z' }, nowIso)).toBe(false)
  })

  it('detects EN & ZH historical time cues accurately without false positives on present-tense queries', () => {
    const nowIso = '2026-08-01T00:00:00.000Z'
    const historicalQueries = [
      '去年我住在哪个城市？',
      '之前我用什么编辑器写代码？',
      '以前我喝咖啡还是喝茶？',
      'What database did we use last year?',
      'Back in 2024 which package manager did I prefer?',
      'What runtime did this repo previously use?',
      'Historically where was I based?',
      'Which IDE did I formerly prefer?',
      '2023年我在做什么项目？',
    ]
    for (const q of historicalQueries) {
      expect(hasHistoricalTimeCue(q, nowIso)).toBe(true)
    }

    const presentQueries = [
      '我现在用什么包管理器？',
      'What editor do I use right now?',
      '帮我看看当前项目的数据库配置',
      '目前住在哪个城市',
      'What is my current timezone?',
      '2026年当前计划有哪些？',
      'Plan for in 2027 release',
    ]
    for (const q of presentQueries) {
      expect(hasHistoricalTimeCue(q, nowIso)).toBe(false)
    }
  })

  it('fixes inverted consolidation gate so explicit replaces runs resolveMemoryConflict and closes derivedFrom + historyFrom atomically', () => {
    const oldPkg = makeRecord('pkg-old', '仓库默认使用 npm 管理依赖', {
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T2_CONSOLIDATED',
    })
    const ownerPkg = makeRecord('pkg-owner', '仓库强制使用 pnpm 管理依赖', {
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'op-owner', detail: 'owner', nature: 'reported' },
    })

    // 1) Explicit replaces with temporal evolution on same-tier target -> commits cleanly via resolveMemoryConflict
    const explicitEvolvePlan = planConsolidationCandidateGate({
      candidateText: '现在从 npm 迁移到 pnpm 管理依赖',
      category: 'user_fact',
      scope: { kind: 'global' },
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: true,
      explicitReplacesId: oldPkg.id,
      sensitive: false,
      activeRecords: [oldPkg],
    })
    expect(explicitEvolvePlan.action).toBe('commit')
    expect(explicitEvolvePlan.replacesId).toBe(oldPkg.id)
    expect(requiresConsolidationConflictDraft({
      gate: explicitEvolvePlan,
      preparedReplaces: oldPkg.id,
      explicitReplaces: oldPkg.id,
      hasInvalidRef: false,
    })).toBe(false)

    // 2) Explicit replaces from lower trust tier against T0_OWNER -> STILL blocked into conflict draft
    const explicitLowAuthPlan = planConsolidationCandidateGate({
      candidateText: '现在改用 yarn 管理依赖',
      category: 'user_fact',
      scope: { kind: 'global' },
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: true,
      explicitReplacesId: ownerPkg.id,
      sensitive: false,
      activeRecords: [ownerPkg],
    })
    expect(explicitLowAuthPlan.action).toBe('stage_draft')
    expect(explicitLowAuthPlan.overrideDraftReason).toBe('conflict')
    expect(explicitLowAuthPlan.conflictPeerIds).toEqual([ownerPkg.id])
    expect(requiresConsolidationConflictDraft({
      gate: explicitLowAuthPlan,
      preparedReplaces: ownerPkg.id,
      explicitReplaces: ownerPkg.id,
      hasInvalidRef: false,
    })).toBe(true)

    // 3) Invalid explicit reference or merge still requires draft confirmation
    expect(requiresConsolidationConflictDraft({
      gate: explicitEvolvePlan,
      preparedReplaces: oldPkg.id,
      explicitReplaces: oldPkg.id,
      hasInvalidRef: true,
    })).toBe(true)

    // 4) applyConflictResolutionInDocument propagates derivedFrom links and appends superseded IDs to historyFrom
    const upstreamParent = makeRecord('up-1', '团队统一采用 monorepo 规范')
    const older = makeRecord('old-fact', '仓库默认使用 npm 管理依赖', {
      derivedFrom: [upstreamParent.id],
    })
    const newer = makeRecord('new-fact', '仓库统一改用 pnpm 管理依赖')
    const downstreamChild = makeRecord('child-1', 'CI 流水线依赖默认包管理器缓存目录', {
      derivedFrom: [older.id],
    })
    const docRecords = [upstreamParent, older, newer, downstreamChild]

    const resolved = applyConflictResolutionInDocument({
      records: docRecords,
      olderId: older.id,
      newerId: newer.id,
      action: 'keep_newer',
      nowIso: '2026-07-01T00:00:00.000Z',
    })
    expect(resolved.result.keptIds).toEqual([newer.id])
    expect(resolved.result.retiredIds).toEqual([older.id])
    expect(newer.historyFrom).toContain(older.id)
    expect(newer.derivedFrom).toContain(upstreamParent.id)
    expect(downstreamChild.derivedFrom).toEqual([newer.id])
    expect(resolved.updatedRecords.map(r => r.id)).toContain(downstreamChild.id)

    // Downstream child remains valid in memoryValidity after atomic re-parenting
    const isValid = memoryValidity({ records: docRecords })
    expect(isValid(newer.id)).toBe(true)
    expect(isValid(downstreamChild.id)).toBe(true)
    expect(isValid(older.id)).toBe(false)
  })

  it('normalizes bilingual EN+CJK subject::attribute slots and catches concurrent slot drift via WriteGateSnapshot.slotRevs', () => {
    const bilingualPairs: ReadonlyArray<readonly [string, string, string]> = [
      ['I prefer Neovim as my code editor', '我平时使用 VS Code 作为代码编辑器', 'user::editor'],
      ['The repo uses pnpm as package manager', '仓库统一使用 npm 管理依赖', 'project::package_manager'],
      ['Primary programming language is Rust', '项目主要编程语言是 TypeScript', 'project::language'],
      ['We migrated to PostgreSQL database', '项目数据库选型改为 SQLite', 'project::database'],
      ['Runtime is Node.js 22', '项目运行时改用 Bun', 'project::runtime:js'],
      ['I am allergic to peanuts', '我对花生严重过敏', 'user::allergy:peanut'],
      ['My timezone is Asia/Shanghai', '我的时区是 UTC+8 北京时间', 'user::timezone'],
      ['I currently live in Shanghai', '我目前常驻北京工作', 'user::location'],
    ]
    for (const [enText, zhText, expectedSlot] of bilingualPairs) {
      expect(normalizeFactSlotKey(enText)).toBe(expectedSlot)
      expect(normalizeFactSlotKey(zhText)).toBe(expectedSlot)
    }

    // Slot-level OCC detects concurrent unslotted EN contradiction on the same slot
    const existingEditor = makeRecord('ed-1', '我平时使用 VS Code 作为代码编辑器', { serialNo: 4 })
    const unrelatedTz = makeRecord('tz-1', 'My timezone is Asia/Shanghai', { serialNo: 5 })
    const baseSnap = captureWriteGateSnapshot(5, 1)
    const gateForEditor = buildTargetScopedWriteGate(
      baseSnap,
      [existingEditor, unrelatedTz],
      [],
      ['user::editor'],
    )
    expect(gateForEditor.slotRevs).toEqual({ 'user::editor': 4 })
    expect(computeSlotRevs([existingEditor, unrelatedTz], ['user::editor', 'user::location'])).toEqual({
      'user::editor': 4,
      'user::location': 0,
    })

    // Unrelated slot write (user::location) does NOT invalidate user::editor slotRevs
    const concurrentLocation = makeRecord('loc-1', 'I live in Shanghai', { serialNo: 6 })
    expect(validateWriteGateSnapshot(gateForEditor, {
      actualRev: 6,
      actualPolicyEpoch: 1,
      records: [existingEditor, unrelatedTz, concurrentLocation],
    })).toEqual({ ok: true })

    // Concurrent EN contradiction in user::editor bumps slot revision -> OCC rejects with rev-drift!
    const concurrentEditor = makeRecord('ed-2', 'I switched to Neovim editor', { serialNo: 7 })
    const drifted = validateWriteGateSnapshot(gateForEditor, {
      actualRev: 7,
      actualPolicyEpoch: 1,
      records: [existingEditor, unrelatedTz, concurrentLocation, concurrentEditor],
    })
    expect(drifted.ok).toBe(false)
    if (!drifted.ok) {
      expect(drifted.stale.state).toBe('stale')
      expect(drifted.stale.reason).toBe('rev-drift')
    }

    // checkWriteGateSync inside lock also throws WriteGateStaleError on slot drift
    expect(() => {
      checkWriteGateSync(
        gateForEditor,
        7,
        7,
        { records: [existingEditor, concurrentEditor] },
        1,
      )
    }).toThrow(WriteGateStaleError)

    // Empty slot captured at 0 also detects first concurrent writer into that slot
    const gateForEmptyLoc = buildTargetScopedWriteGate(baseSnap, [existingEditor], [], ['user::location'])
    expect(gateForEmptyLoc.slotRevs).toEqual({ 'user::location': 0 })
    const emptySlotDrift = validateWriteGateSnapshot(gateForEmptyLoc, {
      actualRev: 6,
      actualPolicyEpoch: 1,
      records: [existingEditor, concurrentLocation],
    })
    expect(emptySlotDrift.ok).toBe(false)
  })

  it('upgrades causal-belief-ripple to typed entities + derivedFrom lineage, loops all supersededRecords, and refutes 1-hop beliefs', () => {
    // 1) Eliminates noisy raw CJK 2-gram false positives ("花生日料" must NOT match "我的生日是五月")
    const allergyOld = makeRecord('al-old', '平时爱吃花生日料和坚果甜点', { status: 'superseded' })
    const allergyNew = makeRecord('al-new', '新查出对花生严重过敏')
    const peanutNoodle = makeRecord('al-dep', '每周五常点招牌花生酱拌面')
    const birthdaySafe = makeRecord('bday-safe', '我的生日是五月十号')
    const allergyReport = analyzeCausalBeliefRipple(allergyNew, allergyOld, [peanutNoodle, birthdaySafe])
    expect(allergyReport.affected.map(a => a.recordId)).toEqual([peanutNoodle.id])

    // 2) Loops ALL supersededRecords ([0..N], not dropping [1..N]) and follows explicit derivedFrom lineage
    const sup0 = makeRecord('sup-0', '前端打包默认使用 webpack', { status: 'superseded' })
    const sup1 = makeRecord('sup-1', '后端测试默认连接 mysql 数据库', { status: 'superseded' })
    const newMerged = makeRecord('new-merged', '项目统一迁移至 vite 与 postgresql 技术栈')
    const depFromSup0 = makeRecord('dep-0', '打包脚本包含 webpack 缓存清理')
    const depFromSup1 = makeRecord('dep-1', '集成测试脚本初始化 mysql 容器')
    const explicitDerived = makeRecord('dep-lineage', '夜间巡检任务复用旧架构基线', {
      derivedFrom: [sup1.id],
    })
    const hop2Node = makeRecord('dep-hop2', '夜间巡检报告会自动归档至运维看板', {
      derivedFrom: [explicitDerived.id],
    })
    const pool = [depFromSup0, depFromSup1, explicitDerived, hop2Node, birthdaySafe]

    const reports = detectCausalBeliefRipples(newMerged, [sup0, sup1], pool)
    expect(reports).toHaveLength(1)
    const multiReport = reports[0]
    expect(multiReport).toBeDefined()
    if (multiReport === undefined) throw new Error('expected ripple report')
    expect(multiReport.supersededRecordIds).toEqual([sup0.id, sup1.id])

    const affectedIds = new Set(multiReport.affected.map(a => a.recordId))
    expect(affectedIds.has(depFromSup0.id)).toBe(true)
    expect(affectedIds.has(depFromSup1.id)).toBe(true)
    expect(affectedIds.has(explicitDerived.id)).toBe(true)
    expect(affectedIds.has(hop2Node.id)).toBe(true)
    expect(affectedIds.has(birthdaySafe.id)).toBe(false)

    const lineageNode = multiReport.affected.find(a => a.recordId === explicitDerived.id)
    expect(lineageNode?.hopDistance).toBe(1)
    expect(lineageNode?.classification).toBe('contradicted_consequence')
    expect(lineageNode?.confidence).toBeGreaterThanOrEqual(0.85)

    // 3) applyCausalRipplesToBeliefs feeds ONLY 1-hop contradicted_consequence (confidence >= 0.85)
    //    into recordBeliefUpdate(..., 'refute', { weight: 2.0 }) without mutating input records
    const tracker = new MemoryUsageTracker()
    const recordedCalls: Array<{ readonly id: MemoryId; readonly outcome: string; readonly weight?: number }> = []
    const spyRecorder: CausalRippleBeliefRecorder = {
      recordBeliefUpdate(id, outcome, opts) {
        recordedCalls.push({ id, outcome, ...(opts?.weight !== undefined ? { weight: opts.weight } : {}) })
        return tracker.recordBeliefUpdate(id, outcome, opts)
      },
    }
    const seedBelief: MemoryBeliefState = {
      confidence: 0.7143,
      supportingEvidence: 3,
      refutingEvidence: 0,
    }
    const readOnlyRecords = [
      { ...depFromSup0, beliefState: seedBelief },
      depFromSup1,
      explicitDerived,
      hop2Node,
    ]
    const deltas = applyCausalRipplesToBeliefs(
      multiReport,
      readOnlyRecords,
      '2026-08-01T12:00:00.000Z',
      { recorder: spyRecorder },
    )

    const deltaIds = new Set(deltas.map(d => d.recordId))
    expect(deltaIds.has(depFromSup0.id)).toBe(true)
    expect(deltaIds.has(depFromSup1.id)).toBe(true)
    expect(deltaIds.has(explicitDerived.id)).toBe(true)
    // 2-hop needs_recheck must NOT be refuted
    expect(deltaIds.has(hop2Node.id)).toBe(false)

    for (const call of recordedCalls) {
      expect(call.outcome).toBe('refute')
      expect(call.weight).toBe(2.0)
    }
    const dep0Delta = deltas.find(d => d.recordId === depFromSup0.id)
    expect(dep0Delta?.nextBelief.refutingEvidence).toBe(2)
    expect(dep0Delta?.nextBelief.confidence).toBeLessThan(seedBelief.confidence)
    // Input record remains completely unmutated (zero <core_memory> mutation)
    expect(readOnlyRecords[0]?.beliefState).toEqual(seedBelief)
  })

  it('links cue/turn episodes via sourceKey + entityKeyHashes and purges them atomically in-tx on forget', async () => {
    const dir = await makeTempDir()
    const timeline = new EpisodicTimelineStore(dir)
    const coreDb = openCoreDb(dir)

    const cueBySeq = timeline.appendEpisode({
      kind: 'cue',
      sessionId: 'sess-forget-1',
      seq: 12,
      summary: '记住我对花生和坚果严重过敏',
      tags: ['饮食'],
    })
    const turnByEntity = timeline.appendEpisode({
      kind: 'turn',
      sessionId: 'sess-forget-2',
      seq: 4,
      summary: '点餐时千万别放花生酱，我对花生严重过敏',
    })
    const unrelatedTurn = timeline.appendEpisode({
      kind: 'turn',
      sessionId: 'sess-keep-1',
      seq: 9,
      summary: '今天重构了 TypeScript 编译器配置',
    })

    expect(cueBySeq?.sourceKey).toBe('sess-forget-1#12')
    expect(cueBySeq?.entityKeyHashes?.length).toBeGreaterThan(0)
    expect(cueBySeq?.tags).toEqual(['饮食'])
    expect(cueBySeq?.memoryIds).toEqual([])
    expect(turnByEntity?.sourceKey).toBe('sess-forget-2#4')
    expect(unrelatedTurn?.sourceKey).toBe('sess-keep-1#9')

    // Zero plaintext in entity key hashes
    const hashes = computeEpisodicEntityKeyHashes('我对花生和坚果严重过敏')
    expect(hashes.every(h => /^[0-9a-f]{16}$/u.test(h))).toBe(true)

    // Atomic in-tx purge closes tombstone resurrection via both sessionSeqs and entity hashes
    const removed = coreDb.withImmediateTx((db, prepare) => timeline.purgeBySessionSeqsOrEntityHashesInTx(db, prepare, {
      sessionSeqs: [{ sessionId: 'sess-forget-1', seqs: [12] }],
      texts: ['我对花生严重过敏'],
    }))
    expect(removed).toBe(2)

    const remaining = timeline.queryEpisodes({ limit: 20 })
    expect(remaining.map(ep => ep.id)).toEqual([unrelatedTurn?.id])
    expect(timeline.queryEpisodes({ query: '花生' })).toEqual([])
    expect(timeline.queryEpisodes({ query: 'TypeScript' })).toHaveLength(1)
  })

  it('recalls superseded historical records on historical cues via store.recall without bumping useCount', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('hist-recall-sess')
    const view = { sessionId: sid }
    const sig = new AbortController().signal

    const first = await store.remember({
      category: 'user_fact',
      text: '我去年住在杭州西湖区工作生活',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'seed-old-city', nature: 'reported' },
      occurredFrom: '2025-01-01T00:00:00.000Z',
    }, view, sig)
    expect(first.state).toBe('active')
    if (first.record === undefined) throw new Error('expected active first record')
    const oldId = first.record.id

    const replaced = await store.correct({
      category: 'user_fact',
      text: '我现在住在上海静安区工作生活',
      replaces: oldId,
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'seed-new-city', nature: 'reported' },
      occurredFrom: '2026-06-01T00:00:00.000Z',
    }, view, sig)
    expect(replaced.state).toBe('active')
    if (replaced.record === undefined) throw new Error('expected active replacement record')
    const newId = replaced.record.id

    const beforeOld = store.history(view).find(r => r.id === oldId)
    expect(beforeOld?.status).toBe('superseded')
    expect(beforeOld?.useCount).toBe(0)

    // Present-tense query must NOT leak the superseded historical record
    const presentHits = await store.recall('我现在住在哪里？', view, undefined, 5, sig)
    expect(presentHits.some(r => r.id === oldId)).toBe(false)
    expect(presentHits.some(r => r.id === newId)).toBe(true)

    // Historical cue query MUST return the superseded record WITHOUT incrementing its useCount
    const historicalHits = await store.recall('我去年住在哪里？', view, undefined, 5, sig)
    const oldHit = historicalHits.find(r => r.id === oldId)
    expect(oldHit).toBeDefined()
    expect(oldHit?.status).toBe('superseded')
    expect(oldHit?.useCount).toBe(0)

    const afterOld = store.history(view).find(r => r.id === oldId)
    expect(afterOld?.useCount).toBe(0)
  })

  it('surfaces [historical] on pre-step personal historical query ("我去年住在哪里？") without LOW_EVIDENCE_ABSTAIN wipe', async () => {
    const home = await makeTempDir('avenlo-opt-r4-hist-prestep-')
    vi.stubEnv('DSH_HOME', home)
    const sid = SessionId('hist-prestep-sess')
    const view = { sessionId: sid }
    const sig = new AbortController().signal

    const seedStore = await MemoryStore.open(join(home, 'avenlo'))
    const first = await seedStore.remember({
      category: 'user_fact',
      text: '我去年住在杭州西湖区工作生活',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('prior-hist-sess'), seqs: [1], detail: 'old-home', nature: 'reported' },
      occurredFrom: '2025-01-01T00:00:00.000Z',
    }, { sessionId: SessionId('prior-hist-sess') }, sig)
    if (first.record === undefined) throw new Error('expected active seed record')
    await seedStore.correct({
      category: 'user_fact',
      text: '今年已经搬到上海浦东新区居住',
      replaces: first.record.id,
      scope: { kind: 'global' },
      source: { sessionId: SessionId('prior-hist-sess'), seqs: [2], detail: 'new-home', nature: 'reported' },
      occurredFrom: '2026-06-01T00:00:00.000Z',
    }, { sessionId: SessionId('prior-hist-sess') }, sig)
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new RecordingReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我去年住在哪里？' }],
      source: { kind: 'user', rpcId: 'hist-q-1' },
    }))
    await agent.whenIdle()

    const req = adapter.requests.at(-1)
    expect(req).toBeDefined()
    if (req === undefined) throw new Error('expected recorded LLM request')
    const memoryTexts = req.messages
      .filter(m => m.source?.kind === 'avenlo-memory')
      .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
      .join('\n')
    expect(memoryTexts).toContain('<recalled_memory>')
    expect(memoryTexts).toContain('[historical]')
    expect(memoryTexts).toContain('杭州')
    expect(memoryTexts).not.toContain('<memory_evidence_gap>')
    expect(view.sessionId).toBe(sid)
  })

  it('runs single-pass MemRL preserving real baseScore gaps across findRecords, selectHybridRecallCandidates, and async formatting', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(async () => {
      runtimeDb.close()
      closeRuntimeDb(dir)
    })
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const semanticIndex = new SemanticIndex()
    const sid = SessionId('memrl-single-pass')
    const view = { sessionId: sid }
    const ts = '2026-07-01T00:00:00.000Z'

    const strongMatch = makeRecord('memrl-strong', 'PostgreSQL 连接池超时排查手册：连接池耗尽与超时根因定位步骤', {
      createdAt: ts,
      lastUsedAt: ts,
    })
    const weakHighUtility = makeRecord('memrl-weak-high-u', '周末去公园散步时随口提了一句超时', {
      createdAt: ts,
      lastUsedAt: ts,
    })
    // Push weakHighUtility to max utility (+10 -> Q_eff ≈ 1.44) while strongMatch stays neutral (0 -> Q_eff = 1.0)
    for (let i = 0; i < 20; i += 1) {
      usageTracker.recordRetrievalFeedback(runtimeDb, {
        kind: 'hit_helpful',
        recordIds: [weakHighUtility.id],
        adoptedRecordIds: [weakHighUtility.id],
        at: ts,
      })
    }
    expect(usageTracker.utilityScoreOf(weakHighUtility.id)).toBeGreaterThanOrEqual(8)
    expect(usageTracker.utilityScoreOf(strongMatch.id)).toBe(0)

    const doc: MemoryDocument = {
      format: 2,
      cautious: false,
      records: [strongMatch, weakHighUtility],
      drafts: [],
      approvals: [],
      evolutions: [],
    }
    const prefs = emptyPreferences()

    // 1) findRecords preserves real BM25 baseScore gap (not erased by 1/(1+0.1*idx)) -> strongMatch stays #1
    const lexicalRanked = engine.findRecords({
      document: doc,
      query: 'PostgreSQL 连接池超时排查',
      category: undefined,
      limit: 5,
      resolvedView: view,
      preferencesDoc: prefs,
      liveMemories: doc,
      livePreferences: prefs,
      contentGeneration: 1,
      prefsGeneration: 1,
      usageTracker,
      nowMs: Date.parse(ts),
    })
    expect(lexicalRanked[0]?.id).toBe(strongMatch.id)

    // 2) Hybrid selectHybridRecallCandidates -> renderRecalledContextAsyncDetailed applies MemRL EXACTLY ONCE:
    //    strongMatch hits BOTH keyword + vector (RRF ≈ 2/61 ≈ 0.0328, Q_eff = 1.0 -> 0.0328)
    //    weakHighUtility hits ONLY keyword rank-2 (RRF ≈ 1/62 ≈ 0.0161):
    //      single-pass 1.44^1 => 0.0232 < 0.0328 (strongMatch stays #1)
    //      double-pass 1.44^2 => 0.0334 > 0.0328 (would wrongly flip if MemRL ran 2x!)
    const resolvedEmbedding = {
      mode: 'local' as const,
      fingerprint: 'fp-memrl-single',
      embedBatch: async (texts: readonly string[]) => texts.map(t => (t.includes('PostgreSQL') ? [1, 0] : [0, 1])),
    }
    const hybridSelection = await engine.selectHybridRecallCandidates({
      snapshotDoc: doc,
      snapshotPrefs: prefs,
      query: 'PostgreSQL 连接池超时排查',
      resolvedView: view,
      limit: 5,
      readOnly: false,
      resolvedEmbedding,
      semanticIndex,
      usageTracker,
      liveMemories: () => doc,
      livePreferences: () => prefs,
      contentGeneration: () => 1,
      prefsGeneration: () => 1,
      getLiveRecord: id => doc.records.find(r => r.id === id),
    })
    expect(hybridSelection.mode).toBe('hybrid')
    expect(hybridSelection.selectedIds[0]).toBe(strongMatch.id)

    const byId = new Map(doc.records.map(r => [r.id, r]))
    const orderedRecords = hybridSelection.selectedIds.flatMap((id) => {
      const rec = byId.get(id)
      return rec === undefined ? [] : [rec]
    })
    const asyncFormatted = await engine.renderRecalledContextAsyncDetailed({
      sessionId: sid,
      visible: new Set(),
      query: 'PostgreSQL 连接池超时排查',
      view,
      maxBytesCap: 2048,
      limit: 5,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      renderLexicalFallback: () => ({ text: '', ids: [] }),
      recallReadOnly: async () => ({
        mode: 'hybrid',
        records: orderedRecords,
        embedded: 2,
        missing: 0,
        complete: true,
      }),
    })
    expect(asyncFormatted.ids[0]).toBe(strongMatch.id)
  })

  it('records MemoHarness stats.helpful on non-substantive hit_helpful (adoptedRecordIds: []) with 0 utilityScore delta', async () => {
    const dir = await makeTempDir()
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(async () => {
      runtimeDb.close()
      closeRuntimeDb(dir)
    })
    const tracker = new MemoryUsageTracker()
    const recId = memoryId('non-substantive-target')

    const afterNonSubstantive = tracker.recordRetrievalFeedback(runtimeDb, {
      kind: 'hit_helpful',
      recordIds: [recId],
      adoptedRecordIds: [],
    })
    expect(afterNonSubstantive.stats.helpful).toBe(1)
    expect(tracker.utilityScoreOf(recId)).toBe(0)
    expect(runtimeDb.loadRetrievalStats([recId]).get(recId)?.utilityScore ?? 0).toBe(0)

    // Substantive adopted hit_helpful still awards +0.5
    const afterSubstantive = tracker.recordRetrievalFeedback(runtimeDb, {
      kind: 'hit_helpful',
      recordIds: [recId],
      adoptedRecordIds: [recId],
    })
    expect(afterSubstantive.stats.helpful).toBe(2)
    expect(tracker.utilityScoreOf(recId)).toBe(0.5)
  })

  it('rerankProceduralCandidatesWithQValue defaults omitted baseScore to 1 and multiplies pre-computed utility directly', () => {
    const a = makeRecord('proc-a', 'skill A')
    const b = makeRecord('proc-b', 'skill B')
    // Omitted baseScore defaults to 1 (no synthetic 1/(1+0.12*idx) decay), so 1.05 > 1.0 flips order
    const omitted = rerankProceduralCandidatesWithQValue(
      [{ record: a }, { record: b }],
      id => (id === b.id ? 1.05 : 1.0),
    )
    expect(omitted.map(r => r.id)).toEqual([b.id, a.id])
    // Exact direct multiplication without tanh distortion: 1.0 * 1.4 > 1.35 * 1.0 (tanh would cap 1.4 around 1.35!)
    const direct = rerankProceduralCandidatesWithQValue(
      [{ record: a, baseScore: 1.35 }, { record: b, baseScore: 1.0 }],
      id => (id === b.id ? 1.4 : 1.0),
    )
    expect(direct.map(r => r.id)).toEqual([b.id, a.id])
    // Deterministic stable tie-breaking preserves original order
    const tied = rerankProceduralCandidatesWithQValue(
      [{ record: a }, { record: b }],
      () => 1.0,
    )
    expect(tied.map(r => r.id)).toEqual([a.id, b.id])
  })
})
