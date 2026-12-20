import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import {
  applyConflictResolutionInDocument,
  closeEpisodicTimelineDb,
  closeRuntimeDb,
  EpisodicTimelineStore,
  isRecordValidAtTime,
  MemoryTombstoneStore,
  planConsolidationCandidateGate,
  ProspectiveMemoryStore,
  requiresConsolidationConflictDraft,
} from '../src/index.ts'
import { memoryId } from '../src/durable.ts'
import { buildConflictGroupId } from '../src/memory-governance.ts'
import { schedulePreStepUsagePromotion } from '../src/index-prestep-helpers.ts'
import { consolidateCues } from '../src/remote.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryV3Companion } from '../src/v3-companion.ts'
import type { MemoryRecord } from '../src/types.ts'

class IdleAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix = 'avenlo-v4-adv-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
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
    source: { sessionId: SessionId('s-adv'), seqs: [1], detail: '对话原话', nature: 'reported' },
    createdAt: '2026-10-01T00:00:00.000Z',
    lastUsedAt: '2026-10-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

describe('Memory 4.0 pre-release adversarial review regression suite', () => {
  it('[P0-1] promotes short_term (explicit and undefined tier) across recordMatchedUsage, executeRecallDetailed, and pre-step without +1 inflation', async () => {
    const dir = await makeTempDir()
    const sessionId = SessionId('s-promo')
    const view = { sessionId }
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    // 1) Explicit short_term promoted via recordMatchedUsage (model-first / filtered search path)
    const explicitShort = (await store.remember({
      category: 'user_fact',
      text: '今天临时用 8787 端口跑网关调试',
      tier: 'short_term',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [1], detail: '原话', nature: 'reported' },
    }, view)).record!
    expect(explicitShort.tier).toBe('short_term')

    const firstHit = await store.recordMatchedUsage([explicitShort.id], view)
    expect(firstHit[0]?.useCount).toBe(1)
    expect(firstHit[0]?.tier).toBe('short_term')

    const secondHit = await store.recordMatchedUsage([explicitShort.id], view)
    expect(secondHit[0]?.useCount).toBe(2)
    expect(secondHit[0]?.tier).toBe('long_term')
    expect(secondHit[0]?.reuseCount).toBe(2)
    expect(secondHit[0]?.sourceIds).toContain(explicitShort.id)

    await store.idle()
    store.close()
    const reopened = await MemoryStore.open(dir)
    cleanups.push(async () => { reopened.close() })
    const persisted = reopened.get(explicitShort.id, view)
    expect(persisted?.tier).toBe('long_term')
    expect(persisted?.reuseCount).toBe(2)
    expect(persisted?.useCount).toBe(2)

    // 2) executeRecallDetailed (lexical readWrite) promotes session short_term without +1 double counting
    const recallRec = (await reopened.remember({
      category: 'user_fact',
      text: '本周临时使用 PostgreSQL 17 容器镜像做压测',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [2], detail: '原话', nature: 'reported' },
    }, view)).record!
    expect(recallRec.tier).toBe('short_term')

    const r1 = await reopened.recallDetailed('PostgreSQL 容器镜像', view)
    expect(r1.records[0]?.useCount).toBe(1)
    const r2 = await reopened.recallDetailed('PostgreSQL 容器镜像', view)
    expect(r2.records[0]?.useCount).toBe(2)
    expect(r2.records[0]?.tier).toBe('long_term')
    expect(r2.records[0]?.reuseCount).toBe(2)

    // 3) agent/pre-step non-readonly async helper promotes on cross-turn injection while skipping Plan mode
    const preStepRec = (await reopened.remember({
      category: 'user_fact',
      text: '临时打开 TRACE_SQL=1 记录慢查询日志',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [3], detail: '原话', nature: 'reported' },
    }, view)).record!
    const ctx = new Context()
    const tracked: Promise<unknown>[] = []
    const trackInFlight = <T>(task: Promise<T>): Promise<T> => { tracked.push(task); return task }
    schedulePreStepUsagePromotion({
      ctx,
      store: reopened,
      ids: [preStepRec.id],
      view,
      signal: new AbortController().signal,
      readOnly: true,
      trackInFlight,
    })
    await Promise.allSettled(tracked)
    expect(reopened.get(preStepRec.id, view)?.useCount).toBe(0)

    schedulePreStepUsagePromotion({
      ctx,
      store: reopened,
      ids: [preStepRec.id],
      view,
      signal: new AbortController().signal,
      readOnly: false,
      trackInFlight,
    })
    schedulePreStepUsagePromotion({
      ctx,
      store: reopened,
      ids: [preStepRec.id],
      view,
      signal: new AbortController().signal,
      readOnly: false,
      trackInFlight,
    })
    await Promise.allSettled(tracked)
    const promotedPreStep = reopened.get(preStepRec.id, view)
    expect(promotedPreStep?.tier).toBe('long_term')
    expect(promotedPreStep?.reuseCount).toBe(2)

    // 4) Legacy format-1 with undefined tier also auto-promotes inside commitLegacyUsageWrite
    const legacyDir = await makeTempDir('avenlo-v4-legacy-')
    const legacyId = memoryId('legacy-short-1')
    await writeFile(join(legacyDir, 'memories.json'), JSON.stringify({
      format: 1,
      cautious: false,
      drafts: [],
      approvals: [],
      evolutions: [],
      records: [{
        id: legacyId,
        factId: legacyId,
        category: 'user_fact',
        text: '旧版本会话临时端口记录 9900',
        scope: { kind: 'session', sessionId },
        source: { sessionId, seqs: [1], detail: 'legacy', nature: 'reported' },
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: '2026-01-01T00:00:00.000Z',
        useCount: 1,
        status: 'active',
        approvedBy: 'owner',
      }],
    }), 'utf8')
    const legacyStore = await MemoryStore.open(legacyDir)
    cleanups.push(async () => { legacyStore.close() })
    const legacyPromoted = await legacyStore.recordMatchedUsage([legacyId], view)
    expect(legacyPromoted[0]?.tier).toBe('long_term')
    expect(legacyPromoted[0]?.useCount).toBe(2)
  })

  it('[P0-2] wires selectExpiredShortTermIds into runDreamHygiene cleanup while keeping T0_OWNER and pinned immune', async () => {
    const dir = await makeTempDir()
    const sessionId = SessionId('s-dream')
    const view = { sessionId }
    const staleDate = '2026-01-01T00:00:00.000Z'

    const unpinnedExpired = makeRecord('exp-unpinned', '今天下午临时借用 3 号会议室', {
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: staleDate,
      lastUsedAt: staleDate,
      useCount: 0,
    })
    const ownerImmune = makeRecord('exp-owner', '主人绝不过期核心约定', {
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T0_OWNER',
      createdAt: staleDate,
      lastUsedAt: staleDate,
      useCount: 0,
    })
    const pinnedImmune = makeRecord('exp-pinned', '置顶短期调试备注永不清理', {
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: staleDate,
      lastUsedAt: staleDate,
      useCount: 0,
    })
    const usedActive = makeRecord('used-short', '临时记一下最近常查的测试账号', {
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: staleDate,
      lastUsedAt: staleDate,
      useCount: 1,
    })

    await writeFile(join(dir, 'memories.json'), JSON.stringify({
      format: 2,
      cautious: false,
      drafts: [],
      approvals: [],
      evolutions: [],
      records: [unpinnedExpired, ownerImmune, pinnedImmune, usedActive],
    }), 'utf8')

    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    await store.setOwnerPreference(pinnedImmune.id, { pinned: true }, null, new AbortController().signal)

    const hygiene = await store.runDreamHygiene({ view })
    expect(hygiene.expiredShortTermIds).toEqual([unpinnedExpired.id])
    expect(hygiene.report.needsAttention.some(item => item.id === unpinnedExpired.id && item.status === 'stale_suspect')).toBe(true)
    expect(store.get(unpinnedExpired.id, view)).toBeUndefined()
    expect(store.get(ownerImmune.id, view)?.status).toBe('active')
    expect(store.get(pinnedImmune.id, view)?.status).toBe('active')
    expect(store.get(usedActive.id, view)?.status).toBe('active')
  })

  it('[P0-3] enables Level 3 scoped_coexist, blocks low-auth L2 override, persists conflictGroupId & occurredTo, and gates direct writes', async () => {
    const wsId = WorkspaceId('ws-adv-1')
    const view = { sessionId: SessionId('s-gov'), workspaceId: wsId }
    const globalNpm = makeRecord('g-npm', '仓库默认使用 npm 管理依赖', {
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T2_CONSOLIDATED',
    })
    const ownerPreferred = makeRecord('owner-pkg', '工作区强制使用 pnpm 管理依赖', {
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      slotKey: 'project:pkg-manager',
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'op-1', detail: 'owner', nature: 'reported' },
    })

    // Level 3: global npm vs workspace pnpm shares lineage -> scoped_coexist commit (not overwritten)
    const l3Plan = planConsolidationCandidateGate({
      candidateText: '当前工作区改用 pnpm 管理依赖',
      category: 'user_fact',
      scope: { kind: 'workspace', workspaceId: wsId },
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [globalNpm],
    })
    expect(l3Plan.action).toBe('commit')
    expect(l3Plan.replacesId).toBeUndefined()
    expect(l3Plan.scopedCoexistPeerIds).toEqual([globalNpm.id])
    expect(requiresConsolidationConflictDraft({ gate: l3Plan, hasInvalidRef: false })).toBe(false)

    // Level 2 low-authority incoming against T0_OWNER -> must NOT fall through to commit
    const l2LowPlan = planConsolidationCandidateGate({
      candidateText: '工作区默认使用 yarn 管理依赖',
      category: 'user_fact',
      scope: { kind: 'workspace', workspaceId: wsId },
      trustTier: 'T3_UNTRUSTED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [ownerPreferred],
    })
    expect(l2LowPlan.action).toBe('stage_draft')
    expect(l2LowPlan.overrideDraftReason).toBe('conflict')
    expect(l2LowPlan.conflictPeerIds).toEqual([ownerPreferred.id])
    expect(l2LowPlan.conflictGroupId).toMatch(/^cg_[0-9a-f]{12}$/)

    // Level 1 auto_supersede_evolve -> gate resolves replacesId and must NOT force conflict draft
    const l1EvolvePlan = planConsolidationCandidateGate({
      candidateText: '现在改用 pnpm 作为包管理器',
      category: 'user_fact',
      scope: { kind: 'global' },
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [globalNpm],
    })
    expect(l1EvolvePlan.action).toBe('commit')
    expect(l1EvolvePlan.replacesId).toBe(globalNpm.id)
    expect(requiresConsolidationConflictDraft({
      gate: l1EvolvePlan,
      preparedReplaces: globalNpm.id,
      hasInvalidRef: false,
    })).toBe(false)

    // End-to-end store: direct write metadata + low-signal noise guard + occurredTo on evolution + conflictGroupId draft
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    await expect(store.remember({
      category: 'user_fact',
      text: '嗯嗯好的',
      trustTier: 'T2_CONSOLIDATED',
      source: { sessionId: view.sessionId, seqs: [1], detail: 'auto', nature: 'reported' },
    }, view)).rejects.toThrow(/低价值寒暄/)

    const gWritten = (await store.remember({
      category: 'user_fact',
      text: '仓库默认使用 npm 管理依赖',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: '原话', nature: 'reported' },
    }, view)).record!
    expect(gWritten.tier).toBe('long_term')
    expect(gWritten.valueScore).toBeGreaterThan(0)
    expect(gWritten.reusableKind).toBeDefined()

    // Scoped coexist commits alongside global without conflict error
    const wsCoexist = (await store.remember({
      category: 'user_fact',
      text: '当前工作区改用 pnpm 管理依赖',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [3], detail: '原话', nature: 'reported' },
    }, view, undefined, { allowCoexistIds: [gWritten.id] })).record!
    expect(store.get(gWritten.id, view)?.status).toBe('active')
    expect(store.get(wsCoexist.id, view)?.status).toBe('active')

    // Evolution replacement closes occurredTo on oldRow
    const evolved = (await store.correct({
      category: 'user_fact',
      text: '当前工作区统一改用 bun 管理依赖',
      domain: 'project',
      kind: 'convention',
      replaces: wsCoexist.id,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [4], detail: '更正', nature: 'reported' },
    }, view, undefined, { allowCoexistIds: [gWritten.id] })).record!
    expect(evolved.status).toBe('active')
    const closedOld = store.history(view).find(r => r.id === wsCoexist.id)
    expect(closedOld?.status).toBe('superseded')
    expect(closedOld?.occurredTo).toBeDefined()

    // Propose conflict draft persists conflictGroupId onto draft & peer record
    const conflictDraft = await store.propose({
      category: 'user_fact',
      text: '仓库默认使用 yarn 管理依赖',
      domain: 'project',
      kind: 'convention',
      replaces: gWritten.id,
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [5], detail: '冲突', nature: 'reported' },
    }, undefined, view, undefined, false, undefined, { draftReason: 'conflict', conflictPeerIds: [gWritten.id] })
    expect(conflictDraft.conflictGroupId).toBe(buildConflictGroupId(conflictDraft.id, gWritten.id))
    expect(store.get(gWritten.id, view)?.conflictGroupId).toBe(conflictDraft.conflictGroupId)
  })

  it('[P0-5] persists dismissRippleAlert across restart, keeps coexist_evolved both active, and guards conflict resolution', async () => {
    const dir = await makeTempDir()
    const v3First = new MemoryV3Companion(dir)
    const oldCity = makeRecord('city-old', '长期居住在北京海淀区')
    const newCity = makeRecord('city-new', '已经搬到上海浦东新区工作', {
      replaces: oldCity.id,
      historyFrom: [oldCity.id],
    })
    const cafeHabit = makeRecord('cafe-bj', '每天下班常去北京中关村咖啡馆写代码')
    const records = [oldCity, newCity, cafeHabit]

    const alertsBefore = v3First.listRippleAlerts(records)
    expect(alertsBefore.length).toBeGreaterThan(0)
    const targetAlert = alertsBefore[0]!
    expect(v3First.dismissRippleAlert(targetAlert.id)).toBe(true)
    await v3First.flushDismissals()
    expect(existsSync(join(dir, 'ripple-dismissals.json'))).toBe(true)
    v3First.close()

    const v3Restarted = new MemoryV3Companion(dir)
    expect(v3Restarted.listRippleAlerts(records)).toHaveLength(0)
    v3Restarted.close()

    // coexist_evolved keeps BOTH active and passes ledger audit; keep_older & non-active guard work safely
    const storeDir = await makeTempDir('avenlo-v4-arb-')
    const view = { sessionId: SessionId('s-arb') }
    const store = await MemoryStore.open(storeDir)
    cleanups.push(async () => { store.close() })

    const older = (await store.remember({
      category: 'user_fact',
      text: '习惯早起喝一杯黑咖啡提神',
      source: { sessionId: view.sessionId, seqs: [1], detail: '原话', nature: 'reported' },
    }, view)).record!
    const newer = (await store.remember({
      category: 'user_fact',
      text: '今年体检后改喝温热乌龙茶养胃',
      source: { sessionId: view.sessionId, seqs: [2], detail: '原话', nature: 'reported' },
    }, view)).record!

    const coexistRes = await store.resolveConflictPair(older.id, newer.id, 'coexist_evolved')
    expect(coexistRes.evolutionKind).toBe('coexist')
    expect(coexistRes.keptIds).toEqual([older.id, newer.id])
    expect(coexistRes.retiredIds).toEqual([])
    expect(store.get(older.id, view)?.status).toBe('active')
    expect(store.get(newer.id, view)?.status).toBe('active')
    expect(isRecordValidAtTime(store.get(older.id, view)!)).toBe(true)
    expect(isRecordValidAtTime(store.get(newer.id, view)!)).toBe(true)
    expect(store.get(older.id, view)?.occurredTo).toBeDefined()
    expect(store.get(newer.id, view)?.occurredFrom).toBeDefined()
    expect((await store.verifyLedger()).ok).toBe(true)

    const keepOlder = await store.resolveConflictPair(older.id, newer.id, 'keep_older')
    expect(keepOlder.keptIds).toEqual([older.id])
    expect(keepOlder.retiredIds).toEqual([newer.id])
    expect((await store.verifyLedger()).ok).toBe(true)
    expect(store.evolutions(view).length).toBeGreaterThanOrEqual(2)

    // Already non-active pair returns safe idempotent empty no-op
    const staleRes = applyConflictResolutionInDocument({
      records: [
        makeRecord('dead-old', '旧文本', { status: 'superseded' }),
        makeRecord('live-new', '新文本', { status: 'active' }),
      ],
      olderId: memoryId('dead-old'),
      newerId: memoryId('live-new'),
      action: 'keep_older',
    })
    expect(staleRes.result.keptIds).toEqual([])
    expect(staleRes.result.retiredIds).toEqual([])
    expect(staleRes.retiredRecords).toEqual([])
  })

  it('[P0-6] prevents prospective same-turn self-firing, cools down until_resolved, and edge-triggers workspace_enter', async () => {
    const dir = await makeTempDir()
    const v3 = new MemoryV3Companion(dir)
    cleanups.push(async () => { v3.close() })

    const captureMsg = '下次提到发布的时候提醒我先检查回滚脚本'
    const captured = await v3.captureUserMessageProspective(captureMsg, 'ws-a', { turnId: 'msg:100' })
    expect(captured?.cadence).toBe('once')

    // Same turnId and same creation utterance MUST NOT self-fire or exhaust once
    const sameTurn = await v3.buildPreStepEnrichment({
      userText: captureMsg,
      hits: [],
      workspaceId: 'ws-a',
      turnId: 'msg:100',
    })
    expect(sameTurn.prospectiveMatches).toHaveLength(0)

    const sameTurnToolStep = await v3.buildPreStepEnrichment({
      userText: '帮我列出发布步骤',
      hits: [],
      workspaceId: 'ws-a',
      turnId: 'msg:100',
    })
    expect(sameTurnToolStep.prospectiveMatches).toHaveLength(0)

    // Next turn mentioning topic triggers once cleanly and disarms
    const nextTurn = await v3.buildPreStepEnrichment({
      userText: '现在开始发布新版服务端',
      hits: [],
      workspaceId: 'ws-a',
      turnId: 'msg:101',
    })
    expect(nextTurn.prospectiveMatches).toHaveLength(1)
    expect(nextTurn.prospectiveMatches[0]?.trigger.status).toBe('fired')

    // until_resolved defaults to 60s cooldown and avoids rewriting prospective.json on repeated tool steps
    const untilRes = await v3.addProspectiveTrigger({
      triggerType: 'topic_mention',
      condition: '压测',
      actionPrompt: '确认 CPU 与内存基线',
      cadence: 'until_resolved',
      workspaceId: 'ws-a',
    })
    expect(untilRes.cooldownMs).toBe(60_000)
    const t0 = new Date('2026-11-01T10:00:00.000Z')
    const hit1 = await v3.prospective.matchAndMarkFired({
      userText: '准备开始压测',
      workspaceId: 'ws-a',
      sessionId: 'sess-p06',
      turnId: 'turn-u1',
      nowIso: t0.toISOString(),
    })
    expect(hit1.some(m => m.trigger.id === untilRes.id)).toBe(true)
    const mtimeAfterHit1 = (await stat(v3.prospective.filePath)).mtimeMs

    const hit2TooSoon = await v3.prospective.matchAndMarkFired({
      userText: '继续压测脚本',
      workspaceId: 'ws-a',
      sessionId: 'sess-p06',
      turnId: 'turn-u2',
      nowIso: new Date(t0.getTime() + 5_000).toISOString(),
    })
    expect(hit2TooSoon).toHaveLength(0)
    expect((await stat(v3.prospective.filePath)).mtimeMs).toBe(mtimeAfterHit1)

    // workspace_enter supports workspaceName matching and fires strictly on entry edges
    const prosStore = new ProspectiveMemoryStore(await makeTempDir('avenlo-v4-wsedge-'))
    const wsTrig = await prosStore.add({
      triggerType: 'workspace_enter',
      condition: 'Avenlo',
      actionPrompt: '先同步最新迁移脚本',
      cadence: 'recurring',
      cooldownMs: 0,
    })
    const enterWs = await prosStore.matchAndMarkFired({
      userText: '查看工程目录',
      sessionId: 'sess-ws',
      workspaceId: 'uuid-ws-avenlo',
      workspaceName: 'Avenlo',
      turnId: 'turn-ws-1',
      nowIso: '2026-11-01T10:00:00.000Z',
    })
    expect(enterWs.map(m => m.trigger.id)).toContain(wsTrig.id)

    const staySameWs = await prosStore.matchAndMarkFired({
      userText: '继续改代码',
      sessionId: 'sess-ws',
      workspaceId: 'uuid-ws-avenlo',
      workspaceName: 'Avenlo',
      turnId: 'turn-ws-2',
      nowIso: '2026-11-01T10:05:00.000Z',
    })
    expect(staySameWs).toHaveLength(0)

    await prosStore.matchAndMarkFired({
      userText: '切到别的仓库',
      sessionId: 'sess-ws',
      workspaceId: 'uuid-other',
      workspaceName: 'OtherRepo',
      turnId: 'turn-ws-3',
      nowIso: '2026-11-01T10:06:00.000Z',
    })
    const reEnterWs = await prosStore.matchAndMarkFired({
      userText: '回到主仓库',
      sessionId: 'sess-ws',
      workspaceId: 'uuid-ws-avenlo',
      workspaceName: 'Avenlo',
      turnId: 'turn-ws-4',
      nowIso: '2026-11-01T10:07:00.000Z',
    })
    expect(reEnterWs.map(m => m.trigger.id)).toContain(wsTrig.id)
  })

  it('[P1-9] recalls C++ episodes accurately via symbol/LIKE fallback and refreshes tombstones across processes', async () => {
    const dir = await makeTempDir()
    const episodic = new EpisodicTimelineStore(dir)
    episodic.appendEpisode({ kind: 'turn', summary: '使用 Rust 优化内存分配池', tags: ['rust', '内存'], scene: '系统编程' })
    episodic.appendEpisode({ kind: 'turn', summary: '使用 C++ 排查内存泄漏问题', tags: ['c++', '内存'], scene: '系统编程' })

    const cppOnly = episodic.queryEpisodes({ query: 'C++' })
    const cppMemory = episodic.queryEpisodes({ query: 'C++ 内存' })
    expect(cppOnly.map(e => e.summary)).toEqual(['使用 C++ 排查内存泄漏问题'])
    expect(cppMemory.map(e => e.summary)).toEqual(['使用 C++ 排查内存泄漏问题'])

    // Even if legacy DB FTS content only indexed plain words without symbol aliases, LIKE verification still recalls accurately
    const legacyDb = new DatabaseSync(episodic.dbPath)
    legacyDb.exec("UPDATE episodic_events_fts SET content = '内存 系统编程' WHERE content LIKE '%内存%'")
    legacyDb.close()
    expect(episodic.queryEpisodes({ query: 'C++ 内存' }).map(e => e.summary)).toEqual(['使用 C++ 排查内存泄漏问题'])

    // Cross-process tombstone statSync refresh + negative cache + workspaceId scoping
    const tombDir = await makeTempDir('avenlo-v4-tomb-sync-')
    const procA = new MemoryTombstoneStore(tombDir)
    const procB = new MemoryTombstoneStore(tombDir)
    expect(procA.list()).toEqual([])
    expect(existsSync(procA.filePath)).toBe(false)

    const wsA = WorkspaceId('ws-tomb-a')
    await procB.recordForget([
      makeRecord('ws-secret', '工作区 A 禁止保留旧迁移密码', {
        scope: { kind: 'workspace', workspaceId: wsA },
      }),
    ], 'forget-ws')

    expect(procA.list()).toHaveLength(1)
    expect(procA.isTombstoned('工作区 A 禁止保留旧迁移密码', { kind: 'global' }, { workspaceId: String(wsA) })).toBe(true)
    expect(procA.isTombstoned('工作区 A 禁止保留旧迁移密码', { kind: 'workspace', workspaceId: WorkspaceId('ws-other') })).toBe(false)
    expect(readFileSync(procA.filePath, 'utf8')).not.toContain('旧迁移密码')
  })

  it('[E2E] verifies real plugin harness for avenlo_memory_search promotion, pre-step prospective non-self-fire, and consolidateCues L1/L3', async () => {
    const root = await makeTempDir('avenlo-v4-e2e-')
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(question => ({
        id: question.id,
        selected: [question.options?.[0]?.label ?? '确认'],
      })),
    }))
    await ctx.plugin(memoryPlugin)
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSession = SessionId('adv-e2e-root')
    const agent = await loop.create(rootSession, { provider: 'mock', model: 'mock' })

    const sendUser = async (text: string): Promise<number> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `rpc-${agent.session.seq}` },
      }))
      await agent.whenIdle()
      return agent.session.snapshotEvents().findLast(
        ev => ev.type === 'user/message' && ev.data.source.kind === 'user',
      )!.seq
    }
    const callTool = (name: string, args: object, idSuffix: string) => ctx.tools.execute({
      name,
      callId: ToolCallId(`call-${name}-${idSuffix}`),
      arguments: args,
      agent,
      signal: new AbortController().signal,
    })

    // 1) Remember session-scoped memory via tool -> gets tier: 'short_term', reusableKind, valueScore
    const seqMem = await sendUser('记住我这次临时调试端口用 9443')
    const remRes = await callTool('avenlo_memory_remember', {
      category: 'user_fact',
      text: '这次临时调试端口用 9443',
      detail: '用户明确指示临时调试端口',
      nature: 'reported',
      scope: 'session',
      domain: 'project',
      source_seq: seqMem,
    }, 'rem-1')
    expect(remRes.isError, JSON.stringify(remRes.content)).not.toBe(true)

    // 2) Cross-turn filtered avenlo_memory_search (hits store.recordMatchedUsage) promotes to long_term on 2nd hit
    const s1 = await callTool('avenlo_memory_search', { query: '9443', domain: 'project' }, 's-1')
    const s2 = await callTool('avenlo_memory_search', { query: '9443', domain: 'project' }, 's-2')
    expect(s1.isError).not.toBe(true)
    expect(s2.isError).not.toBe(true)
    const memoryDir = join(root, 'avenlo', 'memory')
    const storeFile = JSON.parse(readFileSync(join(memoryDir, 'memories.json'), 'utf8')) as {
      records: Array<{ text: string; tier?: string; reuseCount?: number; valueScore?: number }>
    }
    const promotedRow = storeFile.records.find(r => r.text.includes('9443'))
    expect(promotedRow?.tier).toBe('long_term')
    expect(promotedRow?.reuseCount).toBe(2)
    expect(promotedRow?.valueScore).toBeGreaterThan(0)

    // 3) Real user message creating a prospective once trigger must NOT self-exhaust on creation turn
    await sendUser('下次我提到上线发布的时候提醒我检查回滚清单')
    await vi.waitFor(() => {
      expect(existsSync(join(memoryDir, 'prospective.json'))).toBe(true)
    }, { timeout: 3000 })
    const prosFileBefore = JSON.parse(readFileSync(join(memoryDir, 'prospective.json'), 'utf8')) as {
      triggers: Array<{ condition: string; status: string; fireCount: number }>
    }
    const pubTrigBefore = prosFileBefore.triggers.find(t => t.condition.includes('上线发布'))
    expect(pubTrigBefore?.status).toBe('armed')
    expect(pubTrigBefore?.fireCount).toBe(0)

    // Next turn mentioning the topic DOES fire the trigger once cleanly
    await sendUser('现在准备做上线发布了')
    const prosFileAfter = JSON.parse(readFileSync(join(memoryDir, 'prospective.json'), 'utf8')) as {
      triggers: Array<{ condition: string; status: string; fireCount: number }>
    }
    const pubTrigAfter = prosFileAfter.triggers.find(t => t.condition.includes('上线发布'))
    expect(pubTrigAfter?.status).toBe('fired')
    expect(pubTrigAfter?.fireCount).toBe(1)

    // 4) consolidateCues end-to-end L1 auto-evolve (no forced conflict draft)
    const consolidateDir = await makeTempDir('avenlo-v4-cons-')
    const store = await MemoryStore.open(consolidateDir)
    cleanups.push(async () => { store.close() })
    await store.remember({
      category: 'user_fact',
      text: '我住在上海',
      domain: 'daily',
      kind: 'profile',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: rootSession, seqs: [1], detail: 'seed', nature: 'reported' },
    }, { sessionId: rootSession })
    const cueText = '我已经搬到南京，以后我住在南京'
    const cueSeq = await sendUser(cueText)
    const addedCue = await store.recordUserCue(rootSession, cueSeq, cueText)
    expect(addedCue).toBeDefined()
    vi.spyOn(agent, 'tryGenerateEphemeral').mockResolvedValueOnce({
      kind: 'text',
      text: JSON.stringify([{ category: 'user_fact', text: '我已经搬到南京', seqs: [cueSeq], scope: 'global' }]),
    })
    const observeSession: NonNullable<Parameters<typeof consolidateCues>[0]['observe']> = async () => ({
      events: agent.session.snapshotEvents(),
      [Symbol.dispose]() {},
    })
    const consolidated = await consolidateCues({
      ctx,
      store,
      sessionId: rootSession,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: observeSession,
    })
    expect(consolidated.skippedReason).toBeUndefined()
    expect(consolidated.drafts).toEqual([])
    expect(consolidated.committed.map(c => c.text)).toContain('我已经搬到南京')
  }, 20_000)
})
