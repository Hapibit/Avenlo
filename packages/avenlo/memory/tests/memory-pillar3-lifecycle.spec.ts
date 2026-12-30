import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { consolidateEpisodicCluster } from '../src/associative-consolidation.ts'
import { closeCoreDb } from '../src/core-db.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { MemoryIdleScheduler } from '../src/idle-scheduler.ts'
import { resolveMemoryConflict } from '../src/memory-governance.ts'
import { planConsolidationCandidateGate } from '../src/memory-governance-ops.ts'
import { consolidateCues } from '../src/remote-ops.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import {
  archiveAbandonedStaleSuspectRecordsInDocument,
  selectAbandonedStaleSuspectIds,
} from '../src/store-health.ts'
import {
  collectEpisodicConsolidationProposals,
  registerStoreIdleTasks,
} from '../src/store-lifecycle.ts'
import type { MemoryHealthReport, MemoryId, MemoryRecord, MemoryView } from '../src/types.ts'
import { spyEphemeralLlm } from './memory-test-helpers.ts'

class ToolDriverAdapter extends LlmAdapter {
  pending: { readonly name: string; readonly args: () => object } | undefined
  private serial = 0

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (String(request.sessionId ?? '').startsWith('avenlo-bg:')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"facts":[],"conflicts":[],"pitfalls":[]}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const call = this.pending
    this.pending = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`p3-tool-${String(++this.serial)}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function createToolFixture(options: { readonly workspaceId?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-p3-lifecycle-'))
  cleanups.push(async () => {
    closeCoreDb(join(root, 'avenlo'))
    closeRuntimeDb(join(root, 'avenlo'))
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-p3-lifecycle-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  })
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(q => ({ id: q.id, selected: [q.options?.[0]?.label ?? '保存记忆'] })),
  }))
  await ctx.plugin(memory)

  const adapter = new ToolDriverAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('p3-root-session'), { provider: 'mock', model: 'mock' })

  const workspaceId = options.workspaceId === undefined ? undefined : WorkspaceId(options.workspaceId)
  if (workspaceId !== undefined) {
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: workspaceId, sessionIds: [agent.session.id] }],
    } as never)
  }

  const sendTool = async (text: string, toolName: string, args: object) => {
    const msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `rpc-${String(agent.session.seq)}` },
    })
    adapter.pending = { name: toolName, args: () => args }
    agent.followup(msg)
    await agent.whenIdle()
    const resultMsg = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    const raw = resultMsg?.content.map(c => (c.type === 'text' ? c.text : '')).join('') ?? ''
    return {
      isError: resultMsg?.isError === true,
      raw,
      parsed: raw.startsWith('{') ? JSON.parse(raw) as Record<string, unknown> : undefined,
    }
  }

  const openStore = async () => {
    const store = await MemoryStore.open(join(root, 'avenlo'))
    cleanups.push(async () => { store.close() })
    return store
  }

  return { root, ctx, agent, workspaceId, sendTool, openStore }
}

function makeRecord(id: string, text: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const recId = memoryId(id)
  return {
    id: recId,
    factId: recId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { kind: 'session', sessionId: SessionId('s-p3'), seqs: [1], detail: 'seed', nature: 'reported' },
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
  }
}

describe('Pillar 3/4/5 evolution, authority plumbing, lifecycle hygiene, and idle continuation', () => {
  it('defaults avenlo_memory_correct to evolutionIntent="change" (preserving superseded history) and only invalidates on explicit "correct"', async () => {
    const h = await createToolFixture()
    const r1 = await h.sendTool('我住在上海', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '我住在上海',
      detail: '居住城市',
      nature: 'reported',
    })
    expect(r1.isError).toBe(false)
    const firstId = (r1.parsed?.record as { id?: string } | undefined)?.id
    expect(firstId).toBeTruthy()
    if (firstId === undefined) return

    // Omitting evolution_intent defaults to 'change' -> old record becomes 'superseded' (history preserved)
    const r2 = await h.sendTool('我现在搬到杭州了', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: '我现在搬到杭州了',
      detail: '居住城市更新',
      nature: 'reported',
      replaces: firstId,
    })
    expect(r2.isError).toBe(false)
    const secondId = (r2.parsed?.record as { id?: string } | undefined)?.id
    expect(secondId).toBeTruthy()
    if (secondId === undefined) return

    const store = await h.openStore()
    const firstAfterChange = store.getVisibleRecordIncludingHistorical(memoryId(firstId))
    expect(firstAfterChange?.status).toBe('superseded')
    expect(firstAfterChange?.supersededBy).toBe(memoryId(secondId))

    // Explicit evolution_intent='correct' marks old record 'invalidated'
    const r3 = await h.sendTool('搞错了，我其实住在深圳，不是杭州', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: '我住在深圳',
      detail: '事实纠错',
      nature: 'reported',
      replaces: secondId,
      evolution_intent: 'correct',
    })
    expect(r3.isError).toBe(false)
    await store.syncIfStaleOnDisk({ readOnly: true })
    const secondAfterCorrect = store.getVisibleRecordIncludingHistorical(memoryId(secondId))
    expect(secondAfterCorrect).toBeUndefined()
  }, 20_000)

  it('auto-supersedes non-hardcoded-slot peer on avenlo_memory_remember (Redux -> Zustand) and allows L3 scoped_coexist (global pnpm + workspace bun)', async () => {
    const h = await createToolFixture({ workspaceId: 'ws-p3-coexist' })

    // 1) Non-hardcoded slot: Redux -> Zustand cleanly supersedes instead of leaving both active
    const reduxRes = await h.sendTool('本项目状态管理使用 Redux', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '项目使用 Redux',
      detail: '前端状态管理',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(reduxRes.isError).toBe(false)
    const reduxId = (reduxRes.parsed?.record as { id?: string } | undefined)?.id
    expect(reduxId).toBeTruthy()

    const zustandRes = await h.sendTool('项目改用 Zustand，不再用 Redux', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '项目改用 Zustand，不再用 Redux',
      detail: '前端状态管理演进',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(zustandRes.isError).toBe(false)
    const zustandId = (zustandRes.parsed?.record as { id?: string } | undefined)?.id
    expect(zustandId).toBeTruthy()

    // 2) L3 scoped_coexist: global "我用 pnpm" + workspace "本项目改用 bun" coexist cleanly without crashing
    const globalPkgRes = await h.sendTool('我平时用 pnpm 管理包', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '我用 pnpm',
      detail: '全局包管理器偏好',
      nature: 'reported',
      scope: 'global',
    })
    expect(globalPkgRes.isError).toBe(false)

    const wsPkgRes = await h.sendTool('本项目改用 bun', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '本项目改用 bun',
      detail: '当前工作区包管理器',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(wsPkgRes.isError).toBe(false)

    const store = await h.openStore()
    const view: MemoryView = {
      sessionId: h.agent.session.id,
      ...(h.workspaceId !== undefined ? { workspaceId: h.workspaceId } : {}),
    }
    const active = store.listApproved(view)
    expect(active.some(r => r.text.includes('Zustand'))).toBe(true)
    expect(active.some(r => r.text === '项目使用 Redux')).toBe(false)
    if (reduxId !== undefined) {
      expect(store.getVisibleRecordIncludingHistorical(memoryId(reduxId), view)?.status).toBe('superseded')
    }
    expect(active.some(r => r.scope.kind === 'global' && r.text === '我用 pnpm')).toBe(true)
    expect(active.some(r => r.scope.kind === 'workspace' && r.text === '本项目改用 bun')).toBe(true)
  }, 20_000)

  it('evolves T0_OWNER city fact during verified user-utterance consolidation, preserves condition in beliefState, and guards category+scope on reinforceExisting', async () => {
    const h = await createToolFixture({ workspaceId: 'ws-p3-consol' })
    const store = await h.openStore()
    const view: MemoryView = {
      sessionId: h.agent.session.id,
      ...(h.workspaceId !== undefined ? { workspaceId: h.workspaceId } : {}),
    }

    // Seed T0_OWNER global city record + global user_fact for reinforce category/scope guard
    const seededCity = await store.remember(
      {
        category: 'user_fact',
        text: '我住在上海',
        scope: { kind: 'global' },
        trustTier: 'T0_OWNER',
        source: { kind: 'owner-ui', operationId: 'seed-city', detail: 'owner', nature: 'reported' },
      },
      view,
      undefined,
      { confirmed: true, approval: 'owner-ui' },
    )
    expect(seededCity.state).toBe('active')

    const seededGlobalFact = await store.remember(
      {
        category: 'user_fact',
        text: '每周五晚上固定打羽毛球锻炼',
        scope: { kind: 'global' },
        trustTier: 'T0_OWNER',
        source: { kind: 'owner-ui', operationId: 'seed-badminton', detail: 'owner', nature: 'reported' },
      },
      view,
      undefined,
      { confirmed: true, approval: 'owner-ui' },
    )
    expect(seededGlobalFact.state).toBe('active')

    // Send verified direct user/message turns and queue cues
    const msg1 = createUserMessage({
      content: [{ type: 'text', text: '我现在搬到深圳了，平时住在深圳南山' }],
      source: { kind: 'user', rpcId: 'rpc-move-sz' },
    })
    h.agent.followup(msg1)
    await h.agent.whenIdle()
    const msg2 = createUserMessage({
      content: [{ type: 'text', text: '工作日在公司加班时我习惯只喝无糖黑咖啡' }],
      source: { kind: 'user', rpcId: 'rpc-coffee-cond' },
    })
    h.agent.followup(msg2)
    await h.agent.whenIdle()
    const msg3 = createUserMessage({
      content: [{ type: 'text', text: '上次我们一起做完热身后每周五晚上固定打羽毛球锻炼，太开心了' }],
      source: { kind: 'user', rpcId: 'rpc-shared-cat' },
    })
    h.agent.followup(msg3)
    await h.agent.whenIdle()

    const userEvents = h.agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'user')
    const seq1 = userEvents[0]?.seq ?? 1
    const seq2 = userEvents[1]?.seq ?? 2
    const seq3 = userEvents[2]?.seq ?? 3
    const ensureCue = async (seq: number, text: string) => {
      await store.recordUserCue(h.agent.session.id, seq, text)
      expect(store.listUnconsolidatedCues(h.agent.session.id).some(c => c.seq === seq)).toBe(true)
    }
    await ensureCue(seq1, '我现在搬到深圳了，平时住在深圳南山')
    await ensureCue(seq2, '工作日在公司加班时我习惯只喝无糖黑咖啡')
    await ensureCue(seq3, '上次我们一起做完热身后每周五晚上固定打羽毛球锻炼，太开心了')

    spyEphemeralLlm(h.ctx, () => JSON.stringify([
      {
        category: 'user_fact',
        text: '我现在搬到深圳了',
        seqs: [seq1],
        scope: 'global',
      },
      {
        category: 'user_fact',
        text: '只喝无糖黑咖啡',
        seqs: [seq2],
        scope: 'global',
        condition: '工作日在公司加班时',
      },
      {
        category: 'shared_experience',
        text: '每周五晚上固定打羽毛球锻炼',
        seqs: [seq3],
        scope: 'global',
      },
    ]))

    const res = await consolidateCues({
      ctx: h.ctx,
      store,
      sessionId: String(h.agent.session.id),
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({
        events: h.agent.session.snapshotEvents(),
        [Symbol.dispose]() {},
      }),
    })

    // 1) T0_OWNER city evolved directly to active (not trapped in pending draft!)
    expect(res.committed.some(c => c.text === '我现在搬到深圳了')).toBe(true)
    expect(res.drafts.some(d => d.text === '我现在搬到深圳了')).toBe(false)
    if (seededCity.record !== undefined) {
      expect(store.getVisibleRecordIncludingHistorical(seededCity.record.id, view)?.status).toBe('superseded')
    }

    // 2) condition preserved in beliefState.conditions
    const active = store.listApproved(view)
    const coffeeRec = active.find(r => r.text === '只喝无糖黑咖啡')
    expect(coffeeRec?.beliefState?.conditions).toEqual(['工作日在公司加班时'])

    // 3) Different category ('shared_experience' vs existing 'user_fact') was NOT dropped by reinforceExisting
    expect(active.some(r => r.category === 'shared_experience' && r.text === '每周五晚上固定打羽毛球锻炼')).toBe(true)

    // 4) Authority veto preserved for unverified, T3_UNTRUSTED, indirect subagent, and non-L1 overwrites
    const ownerCity = makeRecord('owner-sh', '我住在上海', {
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'op-sh', detail: 'owner', nature: 'reported' },
    })
    const unverifiedArb = resolveMemoryConflict(
      makeRecord('unv-sz', '我现在搬到深圳了', { trustTier: 'T2_CONSOLIDATED' }),
      ownerCity,
    )
    expect(unverifiedArb.level).toBe(2)
    expect(unverifiedArb.evolutionPrimitive).toBeUndefined()

    const untrustedArb = resolveMemoryConflict(
      makeRecord('t3-sz', '我现在搬到深圳了', { trustTier: 'T3_UNTRUSTED' }),
      ownerCity,
      { verifiedOwnerUtterance: true },
    )
    expect(untrustedArb.level).toBe(2)
    expect(untrustedArb.evolutionPrimitive).toBeUndefined()

    const indirectArb = resolveMemoryConflict(
      makeRecord('sub-sz', '我现在搬到深圳了', {
        trustTier: 'T2_CONSOLIDATED',
        source: {
          kind: 'subagent-proposal',
          rootSessionId: SessionId('r'),
          subagentSessionId: SessionId('sub'),
          proposalId: 'p1',
          baseCommitSeq: 1,
          detail: 'subagent',
          nature: 'reported',
        },
      }),
      ownerCity,
      { verifiedOwnerUtterance: true },
    )
    expect(indirectArb.level).toBe(2)
    expect(indirectArb.evolutionPrimitive).toBeUndefined()

    const nonL1Arb = resolveMemoryConflict(
      makeRecord('flat-sz', '我住在深圳', { trustTier: 'T2_CONSOLIDATED' }),
      ownerCity,
      { verifiedOwnerUtterance: true },
    )
    expect(nonL1Arb.level).toBe(2)
    expect(nonL1Arb.evolutionPrimitive).toBeUndefined()

    // Scope guard in planConsolidationCandidateGate: cross-scope match does NOT reinforce_existing
    const scopeGuardPlan = planConsolidationCandidateGate({
      candidateText: '每周五晚上固定打羽毛球锻炼',
      category: 'user_fact',
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-other') },
      trustTier: 'T2_CONSOLIDATED',
      hasExplicitTargets: false,
      sensitive: false,
      activeRecords: [makeRecord('g-bad', '每周五晚上固定打羽毛球锻炼', { scope: { kind: 'global' } })],
    })
    expect(scopeGuardPlan.action).not.toBe('reinforce_existing')
  }, 20_000)

  it('wires demoteFlakyProceduralIds in idle L1, removes duplicate short-term cleanup from dream-hygiene-staging, and archives >30d stale_suspect rows to expired', async () => {
    const nowMs = Date.parse('2026-06-15T00:00:00.000Z')
    const flakyProc = makeRecord('flaky-proc', '使用自定义脚本构建前先清理 dist 目录', {
      domain: 'project',
      kind: 'pitfall',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: '2026-06-10T00:00:00.000Z',
      lastUsedAt: '2026-06-10T00:00:00.000Z',
    })
    const staleOldLow = makeRecord('stale-low', '临时调试标记 low', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      valueScore: 20,
      useCount: 0,
      createdAt: '2026-04-01T00:00:00.000Z',
      lastUsedAt: '2026-04-01T00:00:00.000Z',
    })
    const staleOldHigh = makeRecord('stale-high', '临时调试标记 high', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      valueScore: 80,
      useCount: 3,
      createdAt: '2026-04-01T00:00:00.000Z',
      lastUsedAt: '2026-04-01T00:00:00.000Z',
    })
    const stalePinned = makeRecord('stale-pin', '置顶疑似过时', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      valueScore: 10,
      createdAt: '2026-04-01T00:00:00.000Z',
      lastUsedAt: '2026-04-01T00:00:00.000Z',
    })
    const staleOwner = makeRecord('stale-owner', '主人疑似过时', {
      status: 'stale_suspect',
      trustTier: 'T0_OWNER',
      valueScore: 10,
      createdAt: '2026-04-01T00:00:00.000Z',
      lastUsedAt: '2026-04-01T00:00:00.000Z',
    })
    const staleRecent = makeRecord('stale-recent', '刚标疑似过时 10 天', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      valueScore: 10,
      createdAt: '2026-06-05T00:00:00.000Z',
      lastUsedAt: '2026-06-05T00:00:00.000Z',
    })

    // Priority ordering & exemptions on selectAbandonedStaleSuspectIds
    const selectedBounded = selectAbandonedStaleSuspectIds(
      [staleOldHigh, staleOldLow, stalePinned, staleOwner, staleRecent],
      nowMs,
      { maxBatch: 1, isFactPinned: factId => factId === stalePinned.factId },
    )
    expect(selectedBounded).toEqual([staleOldLow.id])

    const doc: MemoryDocument = {
      format: 2,
      drafts: [],
      records: [flakyProc, staleOldLow, staleOldHigh, stalePinned, staleOwner, staleRecent],
      approvals: [],
      evolutions: [],
      cautious: false,
    }
    const emptyHealth: MemoryHealthReport = {
      score: 100,
      grade: 'healthy',
      generatedAt: '2026-06-15T00:00:00.000Z',
      summary: {
        activeCount: 1,
        coreCoveredCount: 1,
        indexedOverflowCount: 0,
        duplicateClusterCount: 0,
        contradictionCount: 0,
        attentionCount: 0,
        rotCandidateCount: 0,
        codeDriftedCount: 0,
        topicBucketCount: 0,
      },
      duplicates: [],
      contradictions: [],
      needsAttention: [],
      rotCandidates: [],
      codeDrifted: [],
      topicBuckets: [],
    }
    const cleanupShortTermCalls: (readonly MemoryId[])[] = []
    const scheduler = new MemoryIdleScheduler({ now: () => nowMs, defaultMaxL1Ms: 50 })
    registerStoreIdleTasks(scheduler, {
      runCoreDbMaintenance: () => {},
      getMemories: () => doc,
      inspectHealth: () => emptyHealth,
      getRecord: id => doc.records.find(r => r.id === id),
      listLowReliabilityProceduralIds: () => [flakyProc.id],
      isTombstoned: () => false,
      getCommitSeq: () => 1,
      getPolicyEpoch: () => 1,
      mutateDraftOnly: async change => change(doc),
      isFactPinned: factId => factId === stalePinned.factId,
      cleanupExpiredShortTermIds: async (ids) => {
        cleanupShortTermCalls.push(ids)
        return ids
      },
      isEmbeddingEnabled: () => false,
      getPendingBackfillIds: () => [],
      warmVectorsAsync: async () => {},
    })

    const tick = await scheduler.runIdleTick()
    expect(tick.ranL1).toContain('dream-hygiene-staging')
    expect(tick.ranL1).toContain('stale-suspect-archival')
    expect(doc.records.find(r => r.id === flakyProc.id)?.status).toBe('stale_suspect')
    expect(doc.records.find(r => r.id === staleOldLow.id)?.status).toBe('expired')
    expect(doc.records.find(r => r.id === staleOldHigh.id)?.status).toBe('expired')
    expect(doc.records.find(r => r.id === stalePinned.id)?.status).toBe('stale_suspect')
    expect(doc.records.find(r => r.id === staleOwner.id)?.status).toBe('stale_suspect')
    expect(doc.records.find(r => r.id === staleRecent.id)?.status).toBe('stale_suspect')
    // No duplicate short-term cleanup triggered from dream-hygiene-staging
    expect(cleanupShortTermCalls).toHaveLength(0)

    // Direct helper safety check: re-running archive is idempotent
    expect(archiveAbandonedStaleSuspectRecordsInDocument(doc, [staleOldLow.id], () => false, nowMs)).toEqual([])
    await scheduler.dispose()
  })

  it('uses active cluster member IDs for merge targets (preserving separate sourceIds entries) and retains longest unique canonical details', () => {
    const rec1 = makeRecord('ep-1', '部署网关服务发布上线前统一通过 scripts/deploy-gateway.ts 检查配置，端口固定为 8443', {
      category: 'shared_experience',
      tier: 'short_term',
      sourceIds: [memoryId('former-draft-1')],
    })
    const rec2 = makeRecord('ep-2', '部署网关服务发布上线前统一通过 scripts/deploy-gateway.ts 检查配置，除非处于本地 CI 沙箱否则必须启用 TLS', {
      category: 'shared_experience',
      tier: 'short_term',
      sourceIds: [memoryId('former-draft-2')],
    })
    const rec3 = makeRecord('ep-3', '部署网关服务发布上线前统一通过 scripts/deploy-gateway.ts 检查配置，超时设为 30s', {
      category: 'shared_experience',
      tier: 'short_term',
    })
    const rec4 = makeRecord('ep-4', '部署网关服务发布上线前统一通过 scripts/deploy-gateway.ts 检查配置，注意回滚文件 config/gateway.toml 不能丢失', {
      category: 'shared_experience',
      tier: 'short_term',
    })

    const clusters = consolidateEpisodicCluster([rec1, rec2, rec3, rec4])
    expect(clusters).toHaveLength(1)
    const first = clusters[0]
    expect(first?.memberIds).toHaveLength(4)
    expect(new Set(first?.memberIds)).toEqual(new Set([rec1.id, rec2.id, rec3.id, rec4.id]))
    expect(first?.sourceIds).toContain(memoryId('former-draft-1'))
    expect(first?.sourceIds).toContain(memoryId('former-draft-2'))
    // Longest unique entries preserve high-signal file anchor + exception clause
    expect(first?.canonicalText).toContain('config/gateway.toml')
    expect(first?.canonicalText).toContain('除非处于本地 CI 沙箱')

    const doc: MemoryDocument = {
      format: 2,
      drafts: [],
      records: [rec1, rec2, rec3, rec4],
      approvals: [],
      evolutions: [],
      cautious: false,
    }
    const proposals = collectEpisodicConsolidationProposals({
      document: doc,
      isTombstoned: () => false,
      minEpisodes: 2,
      maxDrafts: 2,
    })
    expect(proposals).toHaveLength(1)
    expect(new Set(proposals[0]?.merge)).toEqual(new Set([rec1.id, rec2.id, rec3.id, rec4.id]))
    expect(proposals[0]?.sourceIds).toContain(memoryId('former-draft-1'))
  })

  it('schedules a bounded unref continuation timer when L1 budget overruns so remaining L1 and L2 are not starved, and cancels on activity/dispose', async () => {
    let hrMs = 0
    let nowMs = 1_000_000
    const ran: string[] = []
    const l2Done = Promise.withResolvers<undefined>()

    const scheduler = new MemoryIdleScheduler({
      idleDelayMs: 25,
      defaultMaxL1Ms: 8,
      now: () => nowMs,
      hrNow: () => hrMs,
    })
    scheduler.register({
      id: 'l1-heavy',
      tier: 'L1',
      minIntervalMs: 300_000,
      run: () => { ran.push('l1-heavy'); hrMs += 12 },
    })
    scheduler.register({
      id: 'l1-light',
      tier: 'L1',
      minIntervalMs: 300_000,
      run: () => { ran.push('l1-light'); hrMs += 2 },
    })
    scheduler.register({
      id: 'semantic-vector-backfill',
      tier: 'L2',
      run: () => {
        ran.push('semantic-vector-backfill')
        l2Done.resolve(undefined)
      },
    })

    const tick1 = await scheduler.runIdleTick()
    expect(tick1.ranL1).toEqual(['l1-heavy'])
    expect(tick1.l1BudgetExceeded).toBe(true)
    expect(tick1.ranL2).toEqual([])

    // Without calling runIdleTick manually again, the continuation timer drains remaining L1 + L2
    nowMs += 50
    await Promise.race([
      l2Done.promise,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => { reject(new Error('continuation timer did not run L2 in time')) }, 1_000)
      }),
    ])
    expect(ran).toEqual(['l1-heavy', 'l1-light', 'semantic-vector-backfill'])
    await scheduler.dispose()

    // Activity (notifyTurnStart) clears pending continuation timer before it fires
    let cancelClock = 0
    let cancelledL2Ran = false
    const cancelScheduler = new MemoryIdleScheduler({
      idleDelayMs: 40,
      defaultMaxL1Ms: 8,
      hrNow: () => cancelClock,
    })
    cancelScheduler.register({
      id: 'l1-over',
      tier: 'L1',
      minIntervalMs: 300_000,
      run: () => { cancelClock += 12 },
    })
    cancelScheduler.register({
      id: 'l2-cancelled',
      tier: 'L2',
      run: () => { cancelledL2Ran = true },
    })
    const overTick = await cancelScheduler.runIdleTick()
    expect(overTick.l1BudgetExceeded).toBe(true)
    cancelScheduler.notifyTurnStart()
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    expect(cancelledL2Ran).toBe(false)
    await cancelScheduler.dispose()
  })
})
