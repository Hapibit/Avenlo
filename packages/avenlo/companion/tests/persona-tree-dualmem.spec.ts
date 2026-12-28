import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { AttentionGate } from '../src/attention-arbiter.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { renderExpressionContext } from '../src/context.ts'
import * as companion from '../src/index.ts'
import { CompanionStore } from '../src/store.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { visibleGrowth } from '../src/model.ts'
import {
  buildPersonaTree,
  queryPersonaTree,
  reconcileGrowthWithMemoryChange,
} from '../src/persona-tree.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('DualMem subjective insight stream & PersonaTree 3-layer growth tree', () => {
  it('persists 3-layer evidence -> pattern -> trait hierarchy, rejects cycles, cleans dangling parents, and supports query drill-down', async () => {
    const dir = await makeTempDir('avenlo-personatree-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)

    const trait = await store.addGrowth({
      text: '聊深水区问题时更看重先给直觉再补推导',
      source: 'test-session-1',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-root-1'],
    })
    const pattern = await store.addGrowth({
      text: '连续三次推导数学公式时都先要一个几何类比',
      source: 'test-session-1',
      layer: 'pattern',
      stream: 'subjective_insight',
      parentId: trait.id,
      evidenceMemoryIds: ['mem-pat-1'],
    })
    const evidence = await store.addGrowth({
      text: '讲 SVD 奇异值分解时用拉伸椭圆的比喻一下子就懂了',
      source: 'test-session-1',
      layer: 'evidence',
      stream: 'subjective_insight',
      parentId: pattern.id,
      evidenceMemoryIds: ['mem-ev-1', 'mem-ev-2'],
    })

    // Reject self-cycle and indirect cycle
    await expect(store.editGrowth(trait.id, { parentId: trait.id })).rejects.toThrow(/循环|cycle/iu)
    await expect(store.editGrowth(trait.id, { parentId: evidence.id })).rejects.toThrow(/循环|cycle/iu)

    // Tree structure and query-conditioned drill-down
    const tree = store.personaTree()
    const traitNode = tree.roots.find(r => r.trait.id === trait.id)
    expect(traitNode).toBeDefined()
    expect(traitNode?.children[0]?.trait.id).toBe(pattern.id)
    expect(traitNode?.children[0]?.children[0]?.trait.id).toBe(evidence.id)

    const drill = store.queryPersonaTree('奇异值分解 几何类比', 4)
    expect(drill.combined.map(n => n.id)).toContain(evidence.id)
    expect(drill.combined.map(n => n.id)).toContain(pattern.id)
    expect(drill.combined.map(n => n.id)).toContain(trait.id)

    // Expression context projects active DualMem subjective insights cleanly
    const expr = renderExpressionContext(store.snapshot(), { subjectiveInsights: store.activeSubjectiveInsights(4) })
    expect(expr).toContain('subjectiveInsights')
    expect(expr).toContain('先给直觉再补推导')

    // Reopen from sqlite verifies full PersonaTree & DualMem persistence
    const reopened = await CompanionStore.open(dbPath)
    const reopenedTrait = reopened.personaTree().roots.find(r => r.trait.id === trait.id)
    expect(reopenedTrait?.children[0]?.children[0]?.trait.evidenceMemoryIds).toEqual(['mem-ev-1', 'mem-ev-2'])

    // Removing the middle pattern detaches its child's dangling parentId cleanly
    await reopened.removeGrowth(pattern.id)
    const remainingEvidence = reopened.snapshot().growth.find(g => g.id === evidence.id)
    expect(remainingEvidence?.parentId).toBeUndefined()
  })

  it('reconciles DualMem/PersonaTree on avenlo/memory-changed: demotes unpinned forgotten evidence and propagates needs_review upward on correction', async () => {
    const home = await makeTempDir('avenlo-dualmem-event-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seedStore = await CompanionStore.open(dbPath)
    const parentTrait = await seedStore.addGrowth({
      text: '偏好夜间静音少打扰',
      source: 'test-session-2',
      layer: 'trait',
      stream: 'subjective_insight',
      pinned: true,
      evidenceMemoryIds: ['mem-keep'],
    })
    const childInsight = await seedStore.addGrowth({
      text: '周三晚上写代码时不太喜欢弹提醒',
      source: 'test-session-2',
      layer: 'evidence',
      stream: 'subjective_insight',
      parentId: parentTrait.id,
      evidenceMemoryIds: ['mem-forget-me'],
    })
    const correctedInsight = await seedStore.addGrowth({
      text: '平时偏爱喝冷萃不加糖',
      source: 'test-session-2',
      layer: 'evidence',
      stream: 'subjective_insight',
      parentId: parentTrait.id,
      evidenceMemoryIds: ['mem-correct-me'],
    })

    // Pure reconciliation checks: forget demotes unpinned child, hides from visibleGrowth
    const pureReconcile = reconcileGrowthWithMemoryChange(seedStore.snapshot().growth, {
      kind: 'forget',
      affectedIds: ['mem-forget-me'],
    })
    expect(pureReconcile.changedIds).toContain(childInsight.id)
    const demotedNode = pureReconcile.updated.find(g => g.id === childInsight.id)
    expect(demotedNode?.evidenceStatus).toBe('demoted')
    expect(demotedNode?.invalidatedEvidenceIds).toContain('mem-forget-me')
    expect(visibleGrowth(pureReconcile.updated, 8, Date.now()).some(g => g.id === childInsight.id)).toBe(false)

    // Correction marks child needs_review AND propagates needs_review upward to ancestor parentTrait
    const afterCorrect = reconcileGrowthWithMemoryChange(pureReconcile.updated, {
      kind: 'correct',
      affectedIds: ['mem-correct-me'],
    })
    expect(afterCorrect.updated.find(g => g.id === correctedInsight.id)?.evidenceStatus).toBe('needs_review')
    expect(afterCorrect.updated.find(g => g.id === parentTrait.id)?.evidenceStatus).toBe('needs_review')

    // Pinned parent stays visible in visibleGrowth with needs_review even if its own evidence is forgotten
    const afterParentForget = reconcileGrowthWithMemoryChange(afterCorrect.updated, {
      kind: 'forget',
      affectedIds: ['mem-keep'],
    })
    expect(afterParentForget.updated.find(g => g.id === parentTrait.id)?.evidenceStatus).toBe('needs_review')
    expect(visibleGrowth(afterParentForget.updated, 8, Date.now()).some(g => g.id === parentTrait.id)).toBe(true)

    // Mount real plugin on seeded persona.json and emit live avenlo/memory-changed event!
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const service = ctx.get('avenloCompanion')!
    expect(typeof service.personaTree).toBe('function')
    expect(typeof service.queryPersonaTree).toBe('function')
    expect(buildPersonaTree(afterCorrect.updated).roots.length).toBeGreaterThan(0)
    expect(queryPersonaTree(afterCorrect.updated, '冷萃').combined.some(n => n.id === correctedInsight.id)).toBe(true)

    ctx.emit('avenlo/memory-changed', { kind: 'forget', affectedIds: ['mem-forget-me'] } as never)
    await new Promise(resolve => setTimeout(resolve, 120))

    // Verify plugin persisted the demotion back to sqlite and hid it from visible snapshot!
    const reloaded = await CompanionStore.open(dbPath)
    expect(reloaded.persona().growth.find(g => g.id === childInsight.id)?.evidenceStatus).toBe('demoted')
    expect(reloaded.personaTree().demotedCount).toBe(1)
    expect(reloaded.snapshot().growth.some(g => g.id === childInsight.id)).toBe(false)
    expect(reloaded.activeSubjectiveInsights().some(text => text.includes('不太喜欢弹提醒'))).toBe(false)
  })

  it('keeps default-weight needs_review nodes visible after correct/partial forget, serializes concurrent reconcile, skips no-op writes, and reserves drill-down slots', async () => {
    const dir = await makeTempDir('avenlo-personatree-regress-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)

    // Default weight=1 unpinned item with 2 linked memories
    const partial = await store.addGrowth({
      text: '周末早上偏爱喝浅烘手冲咖啡',
      source: 'regress-1',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-a', 'mem-b'],
    })

    // 1. Correcting mem-a marks needs_review while preserving weight >= 1 visibility floor
    await store.reconcileMemoryChange({ kind: 'correct', affectedIds: ['mem-a'] })
    expect(store.persona().growth.find(g => g.id === partial.id)?.evidenceStatus).toBe('needs_review')
    expect(store.snapshot().growth.some(g => g.id === partial.id)).toBe(true)
    expect(store.activeSubjectiveInsights(5).some(text => text.includes('浅烘手冲咖啡'))).toBe(true)

    // 2. Partial forget of mem-b (while resolving needs_review -> grounded first) keeps node visible
    await store.editGrowth(partial.id, { evidenceStatus: 'grounded' })
    expect(store.persona().growth.find(g => g.id === partial.id)?.invalidatedEvidenceIds).toBeUndefined()
    await store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-a'] })
    expect(store.persona().growth.find(g => g.id === partial.id)?.evidenceStatus).toBe('needs_review')
    expect(store.snapshot().growth.some(g => g.id === partial.id)).toBe(true)

    // 3. Unrelated memory change performs ZERO SQLite writes to persona_base or persona_insights
    const readMaxUpdated = () => store.coreDb().withRead((_db, prepare) => {
      const kv = prepare("SELECT updated_at FROM companion_kv WHERE key = 'persona_base'").get() as { updated_at?: number } | undefined
      const ins = prepare('SELECT MAX(updated_at) AS max_u FROM persona_insights').get() as { max_u?: number } | undefined
      return `${kv?.updated_at ?? 0}:${ins?.max_u ?? 0}`
    }, '')
    const stampBefore = readMaxUpdated()
    await new Promise(resolve => setTimeout(resolve, 25))
    const noopOutcome = await store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-unrelated'] })
    expect(noopOutcome.changedIds).toHaveLength(0)
    expect(readMaxUpdated()).toBe(stampBefore)

    // 4. Concurrent addGrowth + reconcileMemoryChange MUST serialize without dropping reconciliation
    const addPromise = store.addGrowth({
      text: '写代码时喜欢开白噪音',
      source: 'regress-2',
      layer: 'evidence',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-race-1'],
    })
    const reconcilePromise = store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-race-1'] })
    const [addedRace, raceResult] = await Promise.all([addPromise, reconcilePromise])
    expect(raceResult.demotedIds).toContain(addedRace.id)
    expect(store.persona().growth.find(g => g.id === addedRace.id)?.evidenceStatus).toBe('demoted')

    // 5. queryPersonaTree reserves drill-down slots even when primary matches fill maxNodes,
    //    and respects growthEnabled === false
    const parent = await store.addGrowth({
      text: '深度调试缓存一致性问题',
      source: 'regress-3',
      layer: 'trait',
      stream: 'subjective_insight',
      weight: 10,
    })
    const child = await store.addGrowth({
      text: '先画状态机再验证锁边界',
      source: 'regress-3',
      layer: 'evidence',
      stream: 'subjective_insight',
      parentId: parent.id,
    })
    await store.addGrowth({ text: '调试缓存日志字段习惯', source: 'regress-3', weight: 5 })
    await store.addGrowth({ text: '调试缓存过期时间策略', source: 'regress-3', weight: 4 })
    await store.addGrowth({ text: '调试缓存命中率指标', source: 'regress-3', weight: 3 })

    const drilled = store.queryPersonaTree('调试缓存', 4)
    expect(drilled.matched.some(n => n.id === parent.id)).toBe(true)
    expect(drilled.supporting.some(n => n.id === child.id)).toBe(true)

    await store.setGrowthEnabled(false)
    expect(store.queryPersonaTree('调试缓存', 4).combined).toHaveLength(0)
  })

  it('writes PersonaTree/DualMem fields and resolves evidence_status through real avenlo_companion_growth tool execution', async () => {
    const home = await makeTempDir('avenlo-growth-tool-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    let pendingCall: { readonly name: string; readonly args: () => object } | undefined
    let serial = 0
    class GrowthToolAdapter extends LlmAdapter {
      override async * stream(): AsyncIterable<StreamChunk> {
        const call = pendingCall
        pendingCall = undefined
        if (call !== undefined) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId(`gt-${++serial}`),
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

    ctx.llm.registerAdapter(['mock'], new GrowthToolAdapter())
    await mountAgentLoopTestHarness(ctx)
    const agent = await createChatRootAgent(ctx, SessionId('growth-tool-root'), { provider: 'mock', model: 'mock' })

    pendingCall = {
      name: 'avenlo_companion_growth',
      args: () => ({
        action: 'add',
        text: '讲解复杂概念时先用生活类比再推导',
        layer: 'trait',
        stream: 'subjective_insight',
        evidence_memory_ids: ['mem-tool-1'],
        source_seq: agent.session.snapshotEvents().findLast(e => e.type === 'user/message' && e.data.source.kind === 'user')!.seq,
      }),
    }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '以后讲解复杂概念先用生活类比再推导，这样我更容易懂' }],
      source: { kind: 'user', rpcId: 'gt-1' },
    }))
    await agent.whenIdle()

    const service = ctx.get('avenloCompanion')!
    const created = service.personaTree!().subjectiveInsights.find(g => g.text.includes('先用生活类比'))
    expect(created).toBeDefined()
    expect(created?.layer).toBe('trait')
    expect(created?.evidenceMemoryIds).toEqual(['mem-tool-1'])

    // Emit memory correction -> marks needs_review
    ctx.emit('avenlo/memory-changed', { kind: 'correct', affectedIds: ['mem-tool-1'] } as never)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(service.personaTree!().needsReviewCount).toBe(1)

    // Tool edit restores evidence_status -> grounded
    pendingCall = {
      name: 'avenlo_companion_growth',
      args: () => ({
        action: 'edit',
        id: created!.id,
        evidence_status: 'grounded',
        source_seq: agent.session.snapshotEvents().findLast(e => e.type === 'user/message' && e.data.source.kind === 'user')!.seq,
      }),
    }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '这个类比习惯现在还是对的，不用担心' }],
      source: { kind: 'user', rpcId: 'gt-2' },
    }))
    await agent.whenIdle()
    expect(service.personaTree!().needsReviewCount).toBe(0)
  })
})

describe('AttentionGate Pro-Memory feedback self-calibration', () => {
  it('scales category cooldown across replied / dismissed / ignored / silenced_after and backs off global gap on >= 3 consecutive negatives', () => {
    let now = Date.UTC(2026, 10, 5, 10, 0, 0)
    const gate = new AttentionGate({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 75,
    })

    expect(gate.getAmbientCalibration('ambient-checkin').cooldownMultiplier).toBe(1)

    const afterReply = gate.recordAmbientFeedback('ambient-checkin', 'replied', now)
    expect(afterReply.cooldownMultiplier).toBeCloseTo(0.85, 3)
    expect(afterReply.replied).toBe(1)
    expect(afterReply.consecutiveNegative).toBe(0)

    gate.recordAmbientEmitted('ambient-checkin', now)
    const afterDismiss = gate.recordAmbientFeedback('ambient-checkin', 'dismissed', now + 10_000)
    expect(afterDismiss.cooldownMultiplier).toBeGreaterThan(1.2)
    now += 2 * 60 * 60_000 + 1_000
    expect(gate.canEmitAmbient('ambient-checkin', now)).toBe(false)

    const afterSilence = gate.recordAmbientFeedback('ambient-checkin', 'silenced_after', now)
    expect(afterSilence.consecutiveNegative).toBeGreaterThanOrEqual(3)
    expect(afterSilence.cooldownMultiplier).toBeGreaterThanOrEqual(2.4)

    gate.recordAmbientEmitted('other-kind', now)
    now += 21 * 60_000
    expect(gate.canEmitAmbient('ambient-checkin', now)).toBe(false)

    for (let i = 0; i < 6; i += 1) {
      gate.recordAmbientFeedback('ambient-checkin', 'silenced_after', now + i)
    }
    expect(gate.getAmbientCalibration('ambient-checkin').cooldownMultiplier).toBeLessThanOrEqual(4.0)
  })
})
