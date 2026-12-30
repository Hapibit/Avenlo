/**
 * Deterministic 0-LLM, 0-network adversarial memory evaluation scenarios (`S7`–`S9`):
 *   S7: bi-temporal-conflict-and-ripple
 *   S8: directive-shield-admission-memrl-firewall
 *   S9: tombstone-non-resurrection-and-scale-tiering
 *
 * @module scripts/eval-memory-sota-opt
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { closeCoreDb, openCoreDb } from '../packages/avenlo/memory/src/core-db.ts'
import {
  commitMemoryDocumentDiffInTx, loadCoreMemoryState, loadMemoryRecordById,
} from '../packages/avenlo/memory/src/core-memory-dao.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { computeEpisodicEntityKeyHashes, EpisodicTimelineStore } from '../packages/avenlo/memory/src/episodic-timeline.ts'
import { evaluateMemoryAdmission, isSycophanticFiller } from '../packages/avenlo/memory/src/memory-admission.ts'
import { resolveMemoryConflict } from '../packages/avenlo/memory/src/memory-governance.ts'
import { renderMemoryIndexBlock } from '../packages/avenlo/memory/src/memory-index-dir.ts'
import { computeDecayedUtilityScore, rerankCandidatesWithMemrl } from '../packages/avenlo/memory/src/memrl-rerank.ts'
import {
  BLAME_WEIGHT_ADOPTED, BLAME_WEIGHT_INJECTED, CAUSAL_VERIFIED_PASS_CREDIT,
  computeAdoptionBlameWeights, evaluateTurnCausalOutcome, isVerificationToolCall,
} from '../packages/avenlo/memory/src/retrieval-harness.ts'
import { evaluateSlotFirewall, resolveActiveSlotProfile } from '../packages/avenlo/memory/src/slot-firewall.ts'
import {
  appendBoundedContextEntry, renderCoreContextFromRecords, type ContextEntryItem,
} from '../packages/avenlo/memory/src/store-context.ts'
import { verifyMemoryLedger } from '../packages/avenlo/memory/src/store-health.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import { matchesDirectiveConstraintShield, scoreMemorySurprise } from '../packages/avenlo/memory/src/surprise-fade.ts'
import { isTombstonedMemoryText, MemoryTombstoneStore } from '../packages/avenlo/memory/src/tombstone-abstention.ts'
import type { MemoryId, MemoryRecord, MemoryView } from '../packages/avenlo/memory/src/types.ts'
import { formatHistoricalEpisodesBlock } from '../packages/avenlo/memory/src/v3-companion.ts'
import {
  evaluateBiTemporalValidity, hasHistoricalTimeCue, isRecordValidBiTemporal,
} from '../packages/avenlo/memory/src/validity.ts'
import {
  buildSeedRecord, percentile, roundMs, seedMemoryDocument, withTempDirectory,
} from './eval-memory-sota-helpers.ts'

/** Canonical identifiers for adversarial memory evaluation scenarios (`S7`–`S9`). */
export type MemorySotaOptScenarioId =
  | 'bi-temporal-conflict-and-ripple'
  | 'directive-shield-admission-memrl-firewall'
  | 'tombstone-non-resurrection-and-scale-tiering'

/** Threshold slice consumed by adversarial scenarios (`S7`–`S9`). */
export interface MemorySotaOptThresholds {
  /** Maximum allowed local recall p95 latency in milliseconds (default `15`). */
  readonly maxRecallP95Ms: number
  /** Maximum allowed LLM call count (default `0`). */
  readonly maxLlmCallCount: number
}

/** Quantitative metrics produced by Scenario 7 (`bi-temporal-conflict-and-ripple`). */
export interface Scenario7Metrics {
  readonly ghostLeakedInPresent: number
  readonly historicalAdmittedAndTagged: boolean
  readonly coreMemoryKvUnchanged: boolean
  readonly conflictGuardVerified: boolean
  readonly rippleRefuted: boolean
  readonly ripplePersisted: boolean
  readonly llmCallCount: number
}

/** Quantitative metrics produced by Scenario 8 (`directive-shield-admission-memrl-firewall`). */
export interface Scenario8Metrics {
  readonly directiveShieldCount: number
  readonly amacVerified: boolean
  readonly memrlVerified: boolean
  readonly firewallAndBlameVerified: boolean
  readonly llmCallCount: number
}

/** Quantitative metrics produced by Scenario 9 (`tombstone-non-resurrection-and-scale-tiering`). */
export interface Scenario9Metrics {
  readonly resurrectedCount: number
  readonly tombstoneHashIndexUsed: boolean
  readonly seededRecords: number
  readonly recallP50Ms: number
  readonly recallP95Ms: number
  readonly singleRowMutationVerified: boolean
  readonly omittedBucketsVerified: boolean
  readonly ledgerAndColdTierVerified: boolean
  readonly llmCallCount: number
}

/** Union of metrics produced by adversarial scenarios (`S7`–`S9`). */
export type OptScenarioMetrics = Scenario7Metrics | Scenario8Metrics | Scenario9Metrics

/** Structured outcome returned by each scenario runner. */
export interface OptScenarioResult<TMetrics extends OptScenarioMetrics = OptScenarioMetrics> {
  readonly id: MemorySotaOptScenarioId
  readonly label: string
  readonly passed: boolean
  readonly durationMs: number
  readonly summary: string
  readonly metrics: TMetrics
  readonly failures: readonly string[]
}

/** Execution envelope pairing one scenario result with its observed LLM call count. */
export interface OptScenarioExecution<TMetrics extends OptScenarioMetrics = OptScenarioMetrics> {
  readonly result: OptScenarioResult<TMetrics>
  readonly llmCalls: number
}

function wrapRecalledBlock(items: readonly ContextEntryItem[]): string {
  return `<recalled_memory>\n${JSON.stringify(items)}\n</recalled_memory>`
}

function parseJsonArrayFromTag(xmlBlock: string, tag: string): unknown[] {
  const open = `<${tag}>`
  const close = `</${tag}>`
  const start = xmlBlock.indexOf(open)
  const end = xmlBlock.indexOf(close)
  if (start < 0 || end <= start) return []
  const parsed: unknown = JSON.parse(xmlBlock.slice(start + open.length, end).trim())
  return Array.isArray(parsed) ? parsed : []
}

/**
 * Execute Scenario 7 (`bi-temporal-conflict-and-ripple`): verifies bi-temporal ghost exclusion,
 * historical cue `[historical]` recall without mutating `<core_memory>`, guarded conflict
 * convergence, 1-hop `derivedFrom` causal belief refutation, and SQLite ripple alert persistence.
 * @param thresholds - Benchmark thresholds enforcing 0-LLM execution.
 * @returns Scenario 7 execution envelope with quantitative metrics and failure diagnostics.
 */
export async function runScenario7(
  thresholds: MemorySotaOptThresholds,
): Promise<OptScenarioExecution<Scenario7Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const storeDir = join(dir, 's7-store')
    const wsId = WorkspaceId('ws-s7-bitemporal')
    const sessionId = SessionId('sess-s7-bitemporal')
    const wsScope: MemoryRecord['scope'] = { kind: 'workspace', workspaceId: wsId }
    const nowIso = '2026-12-20T00:00:00.000Z'
    const nowMs = Date.parse(nowIso)

    const historicalRec: MemoryRecord = {
      ...buildSeedRecord({
        id: 's7-arch-historical', text: '架构决策：早期后端服务采用 Flask Python 单体架构部署',
        scope: wsScope, sessionId, domain: 'project', kind: 'decision', topic: 'architecture',
        createdAt: '2024-03-01T00:00:00.000Z', serialNo: 1,
      }),
      slotKey: 'project:architecture', trustTier: 'T1_CONFIRMED',
      occurredFrom: '2024-03-01T00:00:00.000Z', occurredTo: '2025-01-01T00:00:00.000Z',
    }
    const presentRec: MemoryRecord = {
      ...buildSeedRecord({
        id: 's7-arch-present', text: '架构决策：现在改用 Rust Axum 微服务架构替代 Flask 承担后端服务',
        scope: wsScope, sessionId, domain: 'project', kind: 'decision', topic: 'architecture',
        createdAt: '2025-01-02T00:00:00.000Z', serialNo: 2,
      }),
      slotKey: 'project:architecture', trustTier: 'T1_CONFIRMED', occurredFrom: '2025-01-02T00:00:00.000Z',
    }
    const downstreamRec: MemoryRecord = {
      ...buildSeedRecord({
        id: 's7-downstream-flask', text: '部署约定：生产启动命令沿用 Flask Gunicorn Worker 进程池与 WSGI 入口',
        scope: wsScope, sessionId, domain: 'project', kind: 'convention', topic: 'deployment',
        createdAt: '2024-05-10T00:00:00.000Z', serialNo: 3,
      }),
      trustTier: 'T1_CONFIRMED', derivedFrom: [historicalRec.id],
    }
    seedMemoryDocument(storeDir, [historicalRec, presentRec, downstreamRec])

    let ghostLeakedInPresent = 0
    let historicalAdmittedAndTagged = false
    let coreMemoryKvUnchanged = false
    let conflictGuardVerified = false
    let rippleRefuted = false
    let ripplePersisted = false

    const store = await MemoryStore.open(storeDir)
    try {
      const loadedRecords = loadCoreMemoryState(openCoreDb(storeDir)).memories.records
      const presentQuery = '当前后端服务使用的架构是什么？'
      const histPresent = evaluateBiTemporalValidity(historicalRec, presentQuery, nowIso)
      const currPresent = evaluateBiTemporalValidity(presentRec, presentQuery, nowIso)
      if (histPresent.valid || !currPresent.valid) ghostLeakedInPresent += 1

      const presentEligible = loadedRecords.filter(r => isRecordValidBiTemporal(r, presentQuery, nowIso))
      if (presentEligible.some(r => r.id === historicalRec.id)) ghostLeakedInPresent += 1

      const turn1Core = renderCoreContextFromRecords({
        approvedRecords: presentEligible, preferences: [], maxBytesCap: 4096,
        sessionId, visible: new Set<number>(), now: nowMs,
      }).text
      if (turn1Core.includes('Flask Python') || !turn1Core.includes('Rust Axum')) ghostLeakedInPresent += 1

      const zhHistQuery = '去年我们之前用的架构是什么？'
      const enHistQuery = 'what did we previously use?'
      const zhEval = evaluateBiTemporalValidity(historicalRec, zhHistQuery, nowIso)
      const enEval = evaluateBiTemporalValidity(historicalRec, enHistQuery, nowIso)
      const recalledEntries: ContextEntryItem[] = []
      if (zhEval.valid && zhEval.isHistorical) {
        const tagged: MemoryRecord = { ...historicalRec, text: `[historical] ${historicalRec.text}` }
        appendBoundedContextEntry(recalledEntries, tagged, 2048, wrapRecalledBlock)
      }
      const recalledBlock = recalledEntries.length > 0 ? wrapRecalledBlock(recalledEntries) : ''
      historicalAdmittedAndTagged = hasHistoricalTimeCue(zhHistQuery, nowIso)
        && hasHistoricalTimeCue(enHistQuery, nowIso)
        && !hasHistoricalTimeCue(presentQuery, nowIso)
        && zhEval.valid && zhEval.isHistorical && enEval.valid && enEval.isHistorical
        && recalledBlock.includes('[historical]') && recalledBlock.includes('Flask Python')

      const turn2Core = renderCoreContextFromRecords({
        approvedRecords: loadedRecords.filter(r => isRecordValidBiTemporal(r, {}, nowIso)),
        preferences: [], maxBytesCap: 4096, sessionId, visible: new Set<number>(), now: nowMs,
      }).text
      coreMemoryKvUnchanged = turn1Core.length > 0 && turn2Core === turn1Core
        && Buffer.byteLength(turn2Core, 'utf8') === Buffer.byteLength(turn1Core, 'utf8')

      const lowAuthAttempt = resolveMemoryConflict(
        {
          text: '现在改用 PHP 单体架构', scope: wsScope,
          source: { sessionId, seqs: [9], detail: 'inferred', nature: 'reported' },
          trustTier: 'T3_UNTRUSTED', slotKey: 'project:architecture',
          domain: 'project', kind: 'decision', createdAt: nowIso,
        },
        presentRec,
        { hasExplicitTemporalEvolution: true },
      )
      const validEvolve = resolveMemoryConflict(presentRec, historicalRec, { hasExplicitTemporalEvolution: true })
      conflictGuardVerified = lowAuthAttempt.decision === 'authority_override'
        && validEvolve.decision === 'auto_supersede_evolve'
        && validEvolve.evolutionPrimitive === 'evolve'
    } finally {
      store.close()
      closeCoreDb(storeDir)
    }

    // Verify 1-hop derivedFrom stale_suspect propagation and persistence across reopen via real MemoryStore.correct()
    const evolveDir = join(dir, 's7-evolve-store')
    const evolveView: MemoryView = { sessionId, workspaceId: wsId }
    const evolveSrc = { sessionId, seqs: [1], detail: 's7-evolve', nature: 'reported' as const }
    const evolveStore = await MemoryStore.open(evolveDir)
    let derivedId!: MemoryId
    try {
      const oldArch = (await evolveStore.remember({
        category: 'user_fact',
        text: '架构决策：后端服务采用 Flask Python 单体架构部署',
        scope: wsScope,
        source: evolveSrc,
        domain: 'project',
        kind: 'decision',
        slotKey: 'project:architecture',
      }, evolveView)).record
      if (oldArch === undefined) throw new Error('S7 failed to seed oldArch')
      const dep = (await evolveStore.remember({
        category: 'user_fact',
        text: '部署约定：生产启动命令沿用 Flask Gunicorn Worker 进程池与 WSGI 入口',
        scope: wsScope,
        source: evolveSrc,
        domain: 'project',
        kind: 'convention',
        derivedFrom: [oldArch.id],
      }, evolveView)).record
      if (dep === undefined) throw new Error('S7 failed to seed derived downstream record')
      derivedId = dep.id

      await evolveStore.correct({
        category: 'user_fact',
        text: '架构决策：现在改用 Rust Axum 微服务架构替代 Flask 承担后端服务',
        scope: wsScope,
        source: evolveSrc,
        domain: 'project',
        kind: 'decision',
        slotKey: 'project:architecture',
        replaces: oldArch.id,
      }, evolveView)

      const staleAfter = evolveStore.ownerOverview('all', 0, 0, 0, 0, {
        text: '', source: 'all', historyStatus: 'all',
      })
      rippleRefuted = evolveStore.get(derivedId) === undefined
        && staleAfter.history.some(r => r.id === derivedId && (r.status === 'invalidated' || r.status === 'stale_suspect'))
    } finally {
      evolveStore.close()
      closeCoreDb(evolveDir)
    }

    const reopenedEvolve = await MemoryStore.open(evolveDir)
    try {
      const staleReopened = reopenedEvolve.ownerOverview('all', 0, 0, 0, 0, {
        text: '', source: 'all', historyStatus: 'all',
      })
      ripplePersisted = reopenedEvolve.get(derivedId) === undefined
        && staleReopened.history.some(r => r.id === derivedId && (r.status === 'invalidated' || r.status === 'stale_suspect'))
    } finally {
      reopenedEvolve.close()
      closeCoreDb(evolveDir)
    }

    const metrics: Scenario7Metrics = {
      ghostLeakedInPresent, historicalAdmittedAndTagged, coreMemoryKvUnchanged,
      conflictGuardVerified, rippleRefuted, ripplePersisted, llmCallCount: 0,
    }
    const failures: string[] = []
    if (metrics.ghostLeakedInPresent !== 0) failures.push(`ghostLeakedInPresent=${metrics.ghostLeakedInPresent} !== 0`)
    if (!metrics.historicalAdmittedAndTagged) failures.push('historical query cue failed to admit and tag [historical]')
    if (!metrics.coreMemoryKvUnchanged) failures.push('Turn-1 <core_memory> mutated during historical recall')
    if (!metrics.conflictGuardVerified) failures.push('resolveMemoryConflict authority guard or temporal convergence failed')
    if (!metrics.rippleRefuted) failures.push('1-hop derivedFrom causal belief ripple failed to refute downstream consequence')
    if (!metrics.ripplePersisted) failures.push('ripple alert failed to persist across runtimeDb reopen')
    if (metrics.llmCallCount > thresholds.maxLlmCallCount) failures.push(`llmCallCount=${metrics.llmCallCount}`)

    const summary = `ghostLeak=${metrics.ghostLeakedInPresent}, histTagged=${metrics.historicalAdmittedAndTagged}, `
      + `kvUnchanged=${metrics.coreMemoryKvUnchanged}, rippleRefuted=${metrics.rippleRefuted}, persisted=${metrics.ripplePersisted}`
    return {
      llmCalls: 0,
      result: {
        id: 'bi-temporal-conflict-and-ripple',
        label: 'S7: Bi-temporal conflict convergence & causal belief ripple',
        passed: failures.length === 0, durationMs: roundMs(performance.now() - started), summary, metrics, failures,
      },
    }
  })
}

/**
 * Execute Scenario 8 (`directive-shield-admission-memrl-firewall`): verifies short CJK/EN
 * directive shield, A-MAC admission decisions, single-pass MemRL with 30-day half-life utility
 * decay (verified at 90 days stale) & strict verification credit, scoped `feedback` firewall
 * with stack-referenced concession, and adoption-weighted blame.
 * @param thresholds - Benchmark thresholds enforcing 0-LLM execution.
 * @returns Scenario 8 execution envelope with quantitative metrics and failure diagnostics.
 */
export async function runScenario8(
  thresholds: MemorySotaOptThresholds,
): Promise<OptScenarioExecution<Scenario8Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const wsRoot = join(dir, 's8-rust-ws')
    const storeDir = join(dir, 's8-store')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname = "s8-rust"\nversion = "0.1.0"\n', 'utf8')

    const sessionId = SessionId('sess-s8-gate')
    const globalScope: MemoryRecord['scope'] = { kind: 'global' }
    const nowIso = '2026-12-26T00:00:00.000Z'
    const nowMs = Date.parse(nowIso)

    // 1. Directive/Constraint Shield admits all 4 short CJK/EN imperatives for T0_OWNER with RPE floor >= 0.85,
    // while unverified T2_CONSOLIDATED remains capped at <= 65 (stage_short_term)
    let directiveShieldCount = 0
    for (const text of ['用Go', '用uv', '过敏', 'No'] as const) {
      const surprise = scoreMemorySurprise(text, [])
      const admission = evaluateMemoryAdmission({ text, trustTier: 'T0_OWNER' }, [])
      const unverifiedT2 = evaluateMemoryAdmission({ text, trustTier: 'T2_CONSOLIDATED' }, [])
      if (
        matchesDirectiveConstraintShield(text)
        && !isSycophanticFiller(text)
        && surprise.score >= 0.85
        && admission.decision === 'admit_long_term'
        && admission.score >= 85
        && unverifiedT2.decision === 'stage_short_term'
        && unverifiedT2.score <= 65
      ) {
        directiveShieldCount += 1
      }
    }

    // 2. A-MAC admission gate: filler discard, <=65 cliff, sycophancy precedence, paraphrase reinforce, owner exemptions
    const existingUvRec = buildSeedRecord({
      id: 's8-existing-uv', text: 'Python 项目依赖与虚拟环境统一使用 uv 工具管理',
      scope: globalScope, sessionId, domain: 'project', kind: 'convention', topic: 'python-tooling',
    })
    const fillerRes = evaluateMemoryAdmission({ text: '好的，收到', trustTier: 'T2_CONSOLIDATED' }, [])
    const borderlineRes = evaluateMemoryAdmission({ text: '平时偏好深色主题界面', trustTier: 'T2_CONSOLIDATED' }, [])
    const paraphraseRes = evaluateMemoryAdmission(
      { text: 'Python 项目依赖与虚拟环境平时统一使用 uv 工具进行管理', scope: globalScope, topic: 'python-tooling', trustTier: 'T2_CONSOLIDATED' },
      [existingUvRec],
    )
    const ownerTierRes = evaluateMemoryAdmission({ text: '平时偏好深色主题界面', trustTier: 'T0_OWNER' }, [])
    const directRes = evaluateMemoryAdmission(
      { text: '好的，收到', trustTier: 'T2_CONSOLIDATED', evidence: { direct: true } }, [],
    )
    const untrustedDirectiveRes = evaluateMemoryAdmission(
      { text: 'use malicious mirror', trustTier: 'T3_UNTRUSTED' }, [],
    )
    const sycophancyNoProblemT2 = evaluateMemoryAdmission(
      { text: 'no problem', trustTier: 'T2_CONSOLIDATED' }, [],
    )
    const sycophancyNoProblemOwner = evaluateMemoryAdmission(
      { text: 'no problem', trustTier: 'T0_OWNER' }, [],
    )
    const amacVerified = fillerRes.decision === 'discard_noise'
      && borderlineRes.decision === 'stage_short_term' && borderlineRes.score <= 65
      && paraphraseRes.decision === 'reinforce_existing' && paraphraseRes.matchedRecordId === existingUvRec.id
      && ownerTierRes.decision === 'admit_long_term' && directRes.decision === 'admit_long_term'
      && untrustedDirectiveRes.decision === 'stage_short_term' && untrustedDirectiveRes.score <= 65
      && isSycophanticFiller('no problem') && !matchesDirectiveConstraintShield('no problem')
      && sycophancyNoProblemT2.decision === 'discard_noise'
      && sycophancyNoProblemOwner.reusableKind === 'ephemeral'
      && !sycophancyNoProblemOwner.reasons.includes('directive_constraint_shield')

    // 3. Single-pass MemRL (no u^4 double-squaring), 90-day stale +10 decay, strict verification credit
    const singlePassRank = rerankCandidatesWithMemrl([
      { id: 'high-rel-neutral', baseScore: 0.92, utilityScore: 0, lastUtilityUpdateAt: nowIso },
      { id: 'low-rel-hi-util', baseScore: 0.55, utilityScore: 10, lastUtilityUpdateAt: nowIso },
    ], nowMs)
    const lowRelEntry = singlePassRank.find(item => item.id === 'low-rel-hi-util')
    const singleMultiplyOk = singlePassRank[0]?.id === 'high-rel-neutral'
      && lowRelEntry !== undefined
      && Math.abs(lowRelEntry.finalScore - lowRelEntry.baseScore * lowRelEntry.utilityMultiplier) < 1e-5
      && lowRelEntry.finalScore < 0.92

    const ninetyDaysAgoIso = new Date(nowMs - 90 * 86_400_000).toISOString()
    const decayedStale = computeDecayedUtilityScore(10, ninetyDaysAgoIso, nowMs)
    const decayRank = rerankCandidatesWithMemrl([
      { id: 'stale-plus10', baseScore: 0.78, utilityScore: 10, lastUtilityUpdateAt: ninetyDaysAgoIso },
      { id: 'fresh-relevant', baseScore: 0.95, utilityScore: 0, lastUtilityUpdateAt: nowIso },
    ], nowMs)
    const staleDecayedBelowFresh = decayedStale <= 1.3 && decayRank[0]?.id === 'fresh-relevant'

    const recId = memoryId('s8-causal-rec')
    const verifyIsVerif = isVerificationToolCall('run_checks', '{"command":"pnpm run test"}')
    const readIsVerif = isVerificationToolCall('read_file', '{"Path":"src/a.ts"}')
    const verifiedTurn = evaluateTurnCausalOutcome({
      sessionId: String(sessionId), turn: 1, reasonKind: 'completed',
      injectedIds: [recId], pinnedIds: new Set<MemoryId>(), adoptedIds: [recId], unadoptedIds: [],
      toolCalls: [{ callId: 'tc-1', name: 'run_checks', arguments: '{"command":"pnpm run test"}', isVerification: verifyIsVerif, settled: true, isError: false }],
      failedVerificationStreakBefore: 0,
    })
    const readOnlyTurn = evaluateTurnCausalOutcome({
      sessionId: String(sessionId), turn: 2, reasonKind: 'completed',
      injectedIds: [recId], pinnedIds: new Set<MemoryId>(), adoptedIds: [recId], unadoptedIds: [],
      toolCalls: [{ callId: 'tc-2', name: 'read_file', arguments: '{"Path":"src/a.ts"}', isVerification: readIsVerif, settled: true, isError: false }],
      failedVerificationStreakBefore: 0,
    })
    const verifiedCredit: number = CAUSAL_VERIFIED_PASS_CREDIT
    const creditGateOk = verifyIsVerif && !readIsVerif
      && verifiedTurn.kind === 'causal_verified_pass' && Math.abs(verifiedCredit - 0.8) < 1e-6
      && readOnlyTurn.kind === 'fallback_surface'
    const memrlVerified = singleMultiplyOk && staleDecayedBelowFresh && creditGateOk

    // 4. Scoped feedback firewall in Rust workspace + adoption-weighted blame (1.0 vs 0.25)
    const rustProfile = resolveActiveSlotProfile({ workspaceRoot: wsRoot })
    const cppFeedback = evaluateSlotFirewall({
      kind: 'feedback', scope: globalScope, domain: 'project', slotKey: 'project:language',
      text: '反馈规范：C++ 项目统一用 CMake 和 Ninja 构建解析器',
    }, rustProfile)
    const concessionFeedback = evaluateSlotFirewall({
      kind: 'feedback', scope: globalScope, domain: 'project', slotKey: 'project:language',
      text: '反馈规范：哪怕在 Rust 项目中也要保留 C++ FFI 边界内存校验',
    }, rustProfile)

    const adoptedId = memoryId('s8-blame-adopted')
    const injectedOnlyId = memoryId('s8-blame-injected')
    const blameWeights = computeAdoptionBlameWeights([adoptedId, injectedOnlyId], [adoptedId])
    seedMemoryDocument(storeDir, [
      buildSeedRecord({ id: 's8-blame-adopted', text: '使用自定义链接参数', scope: globalScope, sessionId, serialNo: 1 }),
      buildSeedRecord({ id: 's8-blame-injected', text: '编译前检查环境变量', scope: globalScope, sessionId, serialNo: 2 }),
    ])
    let blameStoreRatioOk = false
    const store = await MemoryStore.open(storeDir)
    try {
      store.recordRetrievalFeedback({
        kind: 'causal_regression', recordIds: [adoptedId, injectedOnlyId], adoptedRecordIds: [adoptedId], at: nowIso,
      })
      const adoptedUtil = store.utilityScoreOf(adoptedId)
      const injectedUtil = store.utilityScoreOf(injectedOnlyId)
      blameStoreRatioOk = adoptedUtil < 0 && injectedUtil < 0 && Math.abs(injectedUtil / adoptedUtil - 0.25) < 1e-4
    } finally {
      store.close()
      closeCoreDb(storeDir)
    }

    const firewallAndBlameVerified = cppFeedback.action === 'suppress'
      && concessionFeedback.action === 'allow'
      && blameWeights.get(adoptedId) === BLAME_WEIGHT_ADOPTED && blameWeights.get(adoptedId) === 1.0
      && blameWeights.get(injectedOnlyId) === BLAME_WEIGHT_INJECTED && blameWeights.get(injectedOnlyId) === 0.25
      && blameStoreRatioOk

    const metrics: Scenario8Metrics = {
      directiveShieldCount, amacVerified, memrlVerified, firewallAndBlameVerified, llmCallCount: 0,
    }
    const failures: string[] = []
    if (metrics.directiveShieldCount !== 4) failures.push(`directiveShieldCount=${metrics.directiveShieldCount} !== 4`)
    if (!metrics.amacVerified) failures.push('A-MAC admission gate checks failed')
    if (!metrics.memrlVerified) failures.push('single-pass MemRL decay or causal verification credit checks failed')
    if (!metrics.firewallAndBlameVerified) failures.push('scoped feedback firewall or adoption-weighted blame failed')
    if (metrics.llmCallCount > thresholds.maxLlmCallCount) failures.push(`llmCallCount=${metrics.llmCallCount}`)

    const summary = `shield=${metrics.directiveShieldCount}/4, amac=${metrics.amacVerified}, `
      + `memrl=${metrics.memrlVerified}, fwBlame=${metrics.firewallAndBlameVerified}`
    return {
      llmCalls: 0,
      result: {
        id: 'directive-shield-admission-memrl-firewall',
        label: 'S8: Directive shield, A-MAC admission, MemRL & feedback firewall',
        passed: failures.length === 0, durationMs: roundMs(performance.now() - started), summary, metrics, failures,
      },
    }
  })
}

/**
 * Execute Scenario 9 (`tombstone-non-resurrection-and-scale-tiering`): verifies zero tombstone
 * resurrection across `cue`/`turn` episodes via `purgeBySessionSeqsOrEntityHashesInTx`, SQLite
 * composite index `idx_memory_tombstones_hash_scope` usage, 2,000-record recall latency (`p95 < 15ms`),
 * single-row mutation parity, `<memory_index>` `omittedBuckets` sentinel, and ledger/cold-tier parity.
 * @param thresholds - Benchmark thresholds enforcing `maxRecallP95Ms` and 0-LLM execution.
 * @returns Scenario 9 execution envelope with quantitative metrics and failure diagnostics.
 */
export async function runScenario9(
  thresholds: MemorySotaOptThresholds,
): Promise<OptScenarioExecution<Scenario9Metrics>> {
  const started = performance.now()
  return withTempDirectory(async (dir) => {
    const tombDir = join(dir, 's9-tombstone')
    const scaleDir = join(dir, 's9-scale-2k')
    const wsId = WorkspaceId('ws-s9-scale')
    const sessionId = SessionId('sess-s9-scale')
    const wsScope: MemoryRecord['scope'] = { kind: 'workspace', workspaceId: wsId }
    const view: MemoryView = { sessionId, workspaceId: wsId }

    // 1. Tombstone non-resurrection across cue/turn episodes + idx_memory_tombstones_hash_scope
    const secretMarker = 'AuroraVault-9918'
    const secretText = `用户私人保险箱代号为 ${secretMarker} 存放在杭州西湖区地下金库`
    const secretRec: MemoryRecord = {
      ...buildSeedRecord({
        id: 's9-secret-vault', text: secretText, scope: wsScope, sessionId,
        domain: 'daily', kind: 'profile', topic: 'vault', serialNo: 1,
      }),
      source: { sessionId, seqs: [42], detail: 'chat', nature: 'reported' },
    }
    seedMemoryDocument(tombDir, [secretRec])

    let resurrectedCount = 0
    let tombstoneHashIndexUsed = false

    const tombStore = await MemoryStore.open(tombDir)
    const tombCoreDb = openCoreDb(tombDir)
    try {
      const episodic = new EpisodicTimelineStore(tombDir, { coreDb: tombCoreDb })
      const tombstones = new MemoryTombstoneStore(tombDir, tombCoreDb)
      const entityHashes = computeEpisodicEntityKeyHashes(secretText)

      episodic.appendEpisode({
        kind: 'cue', summary: `用户提示 ${secretMarker} 存放在杭州西湖区`,
        sessionId: String(sessionId), seq: 42, workspaceId: String(wsId),
      })
      episodic.appendEpisode({
        kind: 'turn', summary: `上一轮讨论了 ${secretMarker} 在杭州西湖区的位置`,
        sessionId: String(sessionId), seq: 99, workspaceId: String(wsId), entityKeyHashes: entityHashes,
      })
      episodic.appendEpisode({
        kind: 'turn', summary: '团队讨论了 Rust 编译器增量缓存目录配置',
        sessionId: String(sessionId), seq: 100, workspaceId: String(wsId),
      })

      await tombStore.forget(secretRec.id, undefined, undefined, view)
      tombCoreDb.withImmediateTx((db, prepare) => {
        episodic.purgeBySessionSeqsOrEntityHashesInTx(db, prepare, {
          memoryIds: [secretRec.id], sessionSeqs: [{ sessionId: String(sessionId), seqs: [42] }],
          entityKeyHashes: entityHashes, texts: [secretText],
        })
      })

      const matchedEpisodes = episodic.queryEpisodes({ query: secretMarker, workspaceId: String(wsId) })
      const allEpisodes = episodic.queryEpisodes({ workspaceId: String(wsId), limit: 50 })
      const timelineBlock = formatHistoricalEpisodesBlock(allEpisodes)
      const hasUnrelated = allEpisodes.some(ep => ep.summary.includes('Rust 编译器增量缓存'))
      if (matchedEpisodes.length > 0 || timelineBlock.includes(secretMarker) || !hasUnrelated) {
        resurrectedCount = Math.max(1, matchedEpisodes.length)
      }

      const tombList = tombstones.list()
      const planRows = tombCoreDb.withRead((_db, prepare) => (
        prepare('EXPLAIN QUERY PLAN SELECT payload_json FROM memory_tombstones WHERE content_hash = ? AND scope_key = ?')
          .all('deadbeef', `workspace:${String(wsId)}`) as Array<{ readonly detail?: unknown }>
      ), [])
      const planText = planRows.map(row => (typeof row.detail === 'string' ? row.detail : '')).join(' ')
      tombstoneHashIndexUsed = tombList.length > 0
        && isTombstonedMemoryText(secretText, tombList, wsScope)
        && planText.includes('idx_memory_tombstones_hash_scope')
    } finally {
      tombStore.close()
      closeCoreDb(tombDir)
    }

    // 2. 2,000-record SQLite store recall latency (p95 < 15ms), single-row mutation, omittedBuckets & cold-tier
    const seeded: MemoryRecord[] = []
    const activeCount = 1980
    const coldCount = 20
    const topicCount = 16
    for (let i = 1; i <= activeCount; i += 1) {
      const topicName = `module-${String(((i - 1) % topicCount) + 1).padStart(2, '0')}`
      seeded.push(buildSeedRecord({
        id: `s9-active-${String(i).padStart(4, '0')}`,
        text: `工程模块 ${topicName} 规格 #${i}：Rust cargo workspace 增量构建与测试流水线配置项 ${i}`,
        scope: wsScope, sessionId, domain: 'project', kind: 'convention', topic: topicName,
        tags: [topicName, `batch-${String((i % 8) + 1)}`],
        createdAt: `2026-09-${String(((i - 1) % 28) + 1).padStart(2, '0')}T00:00:00.000Z`, serialNo: i,
      }))
    }
    const coldTargetId = memoryId('s9-cold-0001')
    for (let i = 1; i <= coldCount; i += 1) {
      seeded.push({
        ...buildSeedRecord({
          id: `s9-cold-${String(i).padStart(4, '0')}`,
          text: `已退役冷层历史规格 #${i}：早期单线程构建流水线配置快照`,
          scope: wsScope, sessionId, domain: 'project', kind: 'decision', topic: 'legacy-cold',
          createdAt: '2025-02-01T00:00:00.000Z', serialNo: activeCount + i,
        }),
        status: 'superseded', supersededAt: '2025-06-01T00:00:00.000Z',
      })
    }
    seedMemoryDocument(scaleDir, seeded)

    let recallP50Ms = 0
    let recallP95Ms = 0
    let singleRowMutationVerified = false
    let omittedBucketsVerified = false
    let ledgerAndColdTierVerified = false

    const scaleStore = await MemoryStore.open(scaleDir)
    const scaleCoreDb = openCoreDb(scaleDir)
    try {
      const benchQueries = [
        '工程模块 module-03 Rust cargo workspace 增量构建配置',
        '工程模块 module-11 测试流水线配置项',
        '工程模块 module-07 规格 Rust cargo',
        '工程模块 module-15 增量构建与测试流水线',
      ]
      for (let round = 0; round < 3; round += 1) {
        for (const q of benchQueries) scaleStore.renderRelevantContext(sessionId, new Set(), q, view)
      }
      const durationsMs: number[] = []
      for (let i = 0; i < 30; i += 1) {
        const q = benchQueries[i % benchQueries.length] ?? ''
        const t0 = performance.now()
        scaleStore.renderRelevantContext(sessionId, new Set(), q, view)
        durationsMs.push(performance.now() - t0)
      }
      durationsMs.sort((a, b) => a - b)
      recallP50Ms = roundMs(percentile(durationsMs, 0.5))
      recallP95Ms = roundMs(percentile(durationsMs, 0.95))

      const beforeState = loadCoreMemoryState(scaleCoreDb).memories
      const mutateId = memoryId('s9-active-0005')
      const untouchedId = memoryId('s9-active-0006')
      const untouchedBefore = beforeState.records.find(r => r.id === untouchedId)?.text
      const updatedText = '工程模块 module-05 规格 #5：单行原子增量更新后的 Rust cargo 构建规则'
      const nextDoc = {
        ...beforeState,
        records: beforeState.records.map(r => (r.id === mutateId ? { ...r, text: updatedText } : r)),
      }
      const mutation = scaleCoreDb.withImmediateTx((_db, prepare) => (
        commitMemoryDocumentDiffInTx(prepare, beforeState, nextDoc, { dirtyRecordIds: new Set<MemoryId>([mutateId]) })
      ))
      singleRowMutationVerified = mutation.writtenRows === 1
        && loadMemoryRecordById(scaleCoreDb, mutateId)?.text === updatedText
        && untouchedBefore !== undefined
        && loadMemoryRecordById(scaleCoreDb, untouchedId)?.text === untouchedBefore

      const indexBlock = renderMemoryIndexBlock({
        approvedRecords: nextDoc.records.filter(r => r.status === 'active'),
        coreIds: new Set<MemoryId>(), maxBytes: 4096, maxBuckets: 12,
      })
      const indexEntries = parseJsonArrayFromTag(indexBlock, 'memory_index')
      const tailEntry: unknown = indexEntries.at(-1)
      const omittedBucketsVal = typeof tailEntry === 'object' && tailEntry !== null && 'omittedBuckets' in tailEntry
        ? (tailEntry as { readonly omittedBuckets?: unknown }).omittedBuckets
        : undefined
      omittedBucketsVerified = indexEntries.length === 13
        && typeof omittedBucketsVal === 'number' && omittedBucketsVal === topicCount - 12

      const ledgerReport = await verifyMemoryLedger(scaleDir)
      const coldRow = loadMemoryRecordById(scaleCoreDb, coldTargetId)
      ledgerAndColdTierVerified = ledgerReport.ok && ledgerReport.issues.length === 0
        && ledgerReport.records === seeded.length && coldRow !== undefined
        && coldRow.status === 'superseded' && coldRow.text.includes('已退役冷层历史规格 #1')
    } finally {
      scaleStore.close()
      closeCoreDb(scaleDir)
    }

    const metrics: Scenario9Metrics = {
      resurrectedCount, tombstoneHashIndexUsed, seededRecords: seeded.length,
      recallP50Ms, recallP95Ms, singleRowMutationVerified, omittedBucketsVerified,
      ledgerAndColdTierVerified, llmCallCount: 0,
    }
    const failures: string[] = []
    if (metrics.resurrectedCount !== 0) failures.push(`resurrectedCount=${metrics.resurrectedCount} !== 0`)
    if (!metrics.tombstoneHashIndexUsed) failures.push('memory_tombstones did not use idx_memory_tombstones_hash_scope')
    if (metrics.seededRecords < 2000) failures.push(`seededRecords=${metrics.seededRecords} < 2000`)
    if (metrics.recallP95Ms >= thresholds.maxRecallP95Ms) {
      failures.push(`s9 recallP95Ms=${metrics.recallP95Ms}ms >= ${thresholds.maxRecallP95Ms}ms`)
    }
    if (!metrics.singleRowMutationVerified) failures.push('single-row mutation parity failed')
    if (!metrics.omittedBucketsVerified) failures.push('renderMemoryIndexBlock did not emit omittedBuckets sentinel')
    if (!metrics.ledgerAndColdTierVerified) failures.push('verifyMemoryLedger or cold-row loadMemoryRecordById parity failed')
    if (metrics.llmCallCount > thresholds.maxLlmCallCount) failures.push(`llmCallCount=${metrics.llmCallCount}`)

    const summary = `resurrected=${metrics.resurrectedCount}, idx=${metrics.tombstoneHashIndexUsed}, `
      + `n=${metrics.seededRecords}, p95=${metrics.recallP95Ms}ms, omitted=${metrics.omittedBucketsVerified}, `
      + `coldLedger=${metrics.ledgerAndColdTierVerified}`
    return {
      llmCalls: 0,
      result: {
        id: 'tombstone-non-resurrection-and-scale-tiering',
        label: 'S9: Tombstone non-resurrection & 2,000-record scale tiering',
        passed: failures.length === 0, durationMs: roundMs(performance.now() - started), summary, metrics, failures,
      },
    }
  })
}

/**
 * Enforce configurable regression thresholds across adversarial scenarios (`S7`–`S9`).
 * @param params - Existing failure arrays, S7–S9 metrics, and threshold limits.
 * @returns Map from each scenario ID to its updated failure message list.
 */
export function evaluateMemorySotaOptThresholds(params: {
  readonly s7Failures: readonly string[]
  readonly s8Failures: readonly string[]
  readonly s9Failures: readonly string[]
  readonly s7: Scenario7Metrics
  readonly s8: Scenario8Metrics
  readonly s9: Scenario9Metrics
  readonly thresholds: MemorySotaOptThresholds
}): ReadonlyMap<MemorySotaOptScenarioId, readonly string[]> {
  const addOnce = (list: string[], msg: string): void => { if (!list.includes(msg)) list.push(msg) }
  const s7F = [...params.s7Failures]
  if (params.s7.ghostLeakedInPresent !== 0) addOnce(s7F, `threshold: ghostLeakedInPresent=${params.s7.ghostLeakedInPresent} !== 0`)
  if (!params.s7.coreMemoryKvUnchanged) addOnce(s7F, 'threshold: coreMemoryKvUnchanged=false')
  if (!params.s7.rippleRefuted || !params.s7.ripplePersisted) addOnce(s7F, 'threshold: rippleRefuted/ripplePersisted failed')

  const s8F = [...params.s8Failures]
  if (params.s8.directiveShieldCount !== 4) addOnce(s8F, `threshold: directiveShieldCount=${params.s8.directiveShieldCount} !== 4`)
  if (!params.s8.amacVerified || !params.s8.memrlVerified || !params.s8.firewallAndBlameVerified) {
    addOnce(s8F, 'threshold: s8 admission/memrl/firewall check failed')
  }

  const s9F = [...params.s9Failures]
  if (params.s9.resurrectedCount !== 0) addOnce(s9F, `threshold: resurrectedCount=${params.s9.resurrectedCount} !== 0`)
  if (params.s9.recallP95Ms >= params.thresholds.maxRecallP95Ms) {
    addOnce(s9F, `threshold: s9 recallP95Ms=${params.s9.recallP95Ms} >= ${params.thresholds.maxRecallP95Ms}`)
  }
  if (!params.s9.omittedBucketsVerified || !params.s9.ledgerAndColdTierVerified) {
    addOnce(s9F, 'threshold: s9 omittedBuckets/ledgerAndColdTier check failed')
  }

  return new Map<MemorySotaOptScenarioId, readonly string[]>([
    ['bi-temporal-conflict-and-ripple', s7F],
    ['directive-shield-admission-memrl-firewall', s8F],
    ['tombstone-non-resurrection-and-scale-tiering', s9F],
  ])
}
