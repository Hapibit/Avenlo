import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import {
  AttentionGate,
  type AttentionEscalationChangedEvent,
} from '../src/attention-arbiter.ts'
import { CompanionStore } from '../src/store.ts'
import { CompanionUiRemote } from '../src/remote.ts'
import * as companion from '../src/index.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('AttentionGate', () => {
  it('enforces ambient 20m global gap, 4/day cap, 2h category cooldown, proactivity and silent/call gates', () => {
    let clock = Date.UTC(2026, 3, 10, 9, 0, 0)
    let silent = false
    let hasActiveCall = false
    let proactivity: number | undefined = 65

    const gate = new AttentionGate({
      now: () => clock,
      isSilent: () => silent,
      hasActiveCall: () => hasActiveCall,
      readProactivity: () => proactivity,
    })

    // Proactivity gate (< 40 or undefined suppressed)
    proactivity = 39
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)
    proactivity = undefined
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)
    proactivity = 40
    expect(gate.canEmitAmbient('hunger', clock)).toBe(true)

    // Silent & active call gates
    silent = true
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)
    silent = false
    hasActiveCall = true
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)
    hasActiveCall = false

    // 1st emission: hunger
    expect(gate.canEmitAmbient('hunger', clock)).toBe(true)
    gate.recordAmbientEmitted('hunger', clock)
    expect(gate.ambientDailyCount(clock)).toBe(1)

    // Global 20m min gap blocks even a different category
    clock += 19 * 60_000
    expect(gate.canEmitAmbient('thirst', clock)).toBe(false)

    // After 20m: different category allowed, same category still blocked by 2h cooldown
    clock += 1 * 60_000
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)
    expect(gate.canEmitAmbient('thirst', clock)).toBe(true)
    gate.recordAmbientEmitted('thirst', clock)

    // 3rd & 4th emissions hit daily cap of 4
    clock += 20 * 60_000
    expect(gate.canEmitAmbient('sleepiness', clock)).toBe(true)
    gate.recordAmbientEmitted('sleepiness', clock)

    clock += 20 * 60_000
    expect(gate.canEmitAmbient('diary', clock)).toBe(true)
    gate.recordAmbientEmitted('diary', clock)
    expect(gate.ambientDailyCount(clock)).toBe(4)

    // 5th emission blocked even after 3h (daily cap reached)
    clock += 3 * 60 * 60_000
    expect(gate.canEmitAmbient('hunger', clock)).toBe(false)

    // Next local calendar day resets daily cap and allows emission again
    clock += 24 * 60 * 60_000
    expect(gate.ambientDailyCount(clock)).toBe(0)
    expect(gate.canEmitAmbient('hunger', clock)).toBe(true)
  })

  it('maintains bounded ambient candidate pool (max 5) with category/dedupeKey merge and TTL expiry', () => {
    let clock = Date.UTC(2026, 3, 10, 10, 0, 0)
    const gate = new AttentionGate({ now: () => clock, maxCandidates: 5 })

    // Dedupe by default category when dedupeKey is omitted
    const first = gate.enqueueAmbient({ category: 'hunger', text: '有点饿了', ttlMs: 60_000 })
    const merged = gate.enqueueAmbient({ category: 'hunger', text: '真的很饿了', ttlMs: 120_000 })
    expect(merged.id).toBe(first.id)
    expect(merged.text).toBe('真的很饿了')

    // Dedupe by explicit dedupeKey within same category vs distinct dedupeKeys
    gate.enqueueAmbient({ category: 'diary', dedupeKey: 'diary-1', text: '日记草稿 1', ttlMs: 30_000 })
    gate.enqueueAmbient({ category: 'diary', dedupeKey: 'diary-1', text: '日记终稿 1', ttlMs: 30_000 })
    gate.enqueueAmbient({ category: 'diary', dedupeKey: 'diary-2', text: '日记 2', ttlMs: 90_000 })
    gate.enqueueAmbient({ category: 'thirst', text: '想喝水', ttlMs: 90_000 })
    gate.enqueueAmbient({ category: 'sleepiness', text: '有点困', ttlMs: 90_000 })
    // Pool now has 5 unique keys: hunger, diary-1, diary-2, thirst, sleepiness
    // Adding a 6th evicts the oldest ('hunger')
    gate.enqueueAmbient({ category: 'stretch', text: '伸个懒腰', ttlMs: 90_000 })

    // Advance 40s: diary-1 (ttl 30s) expires, remaining 4 stay
    clock += 40_000
    const drained = gate.drainAmbient(clock)
    expect(drained.map(item => item.dedupeKey)).toEqual(['diary-2', 'thirst', 'sleepiness', 'stretch'])
    // Draining empties the pool
    expect(gate.drainAmbient(clock)).toEqual([])
  })

  it('hard-isolates escalation from proactivity=0, silent, active call, and exhausted ambient quota', () => {
    let clock = Date.UTC(2026, 3, 10, 12, 0, 0)
    const events: AttentionEscalationChangedEvent[] = []
    const gate = new AttentionGate({
      now: () => clock,
      isSilent: () => true,
      hasActiveCall: () => true,
      readProactivity: () => 0,
      onEscalationChanged: (event) => { events.push(event) },
    })

    // Exhaust ambient daily cap completely
    for (let index = 0; index < 4; index += 1) {
      gate.recordAmbientEmitted(`cat-${index}`, clock)
      clock += 25 * 60_000
    }
    expect(gate.ambientDailyCount(clock)).toBe(4)
    expect(gate.canEmitAmbient('other', clock)).toBe(false)

    // Escalation must still succeed and never be silently dropped
    const raised = gate.raiseEscalation({
      sessionId: 'sess-alpha',
      kind: 'mandate-expired',
      dedupeKey: 'mandate:m-1',
      title: '托管授权已到期，需要你拍板续期',
      detail: '任务仍在等待文件写入审批',
      severity: 'critical',
    })
    expect(raised.sessionId).toBe('sess-alpha')
    expect(raised.suspended).toBe(false)
    expect(raised.occurrences).toBe(1)
    expect(gate.listEscalations('sess-alpha')).toHaveLength(1)
    // Ambient daily count untouched by escalation
    expect(gate.ambientDailyCount(clock)).toBe(4)
    expect(events).toEqual([
      {
        action: 'raised',
        sessionId: 'sess-alpha',
        escalationId: raised.id,
        panicSilent: false,
        count: 1,
      },
    ])
  })

  it('bounds escalations at 16 per session, merges by dedupeKey, suspends on panic-silent without dropping, and supports ack/clear', () => {
    let clock = Date.UTC(2026, 3, 10, 14, 0, 0)
    const events: AttentionEscalationChangedEvent[] = []
    const gate = new AttentionGate({
      now: () => clock,
      onEscalationChanged: (event) => { events.push(event) },
    })

    // Fill 18 distinct escalations in sess-1 -> bounded to latest 16
    for (let index = 0; index < 18; index += 1) {
      clock += 1_000
      gate.raiseEscalation({
        sessionId: 'sess-1',
        kind: 'permission-blocked',
        dedupeKey: `perm-${index}`,
        title: `权限待审批 #${index}`,
      })
    }
    const bounded = gate.listEscalations('sess-1')
    expect(bounded).toHaveLength(16)
    expect(bounded[0]?.dedupeKey).toBe('perm-2')
    expect(bounded[15]?.dedupeKey).toBe('perm-17')

    // Dedupe merge updates existing entry in place and increments occurrences
    clock += 1_000
    const merged = gate.raiseEscalation({
      sessionId: 'sess-1',
      kind: 'permission-blocked',
      dedupeKey: 'perm-17',
      title: '权限待审批 #17（再次阻塞）',
      severity: 'critical',
    })
    expect(merged.id).toBe(bounded[15]?.id)
    expect(merged.occurrences).toBe(2)
    expect(merged.severity).toBe('critical')
    expect(gate.listEscalations('sess-1')).toHaveLength(16)

    // Panic-silent suspends escalations without dropping them; ambient pool is cleared
    gate.enqueueAmbient({ category: 'hunger', text: '饿了', ttlMs: 60_000 })
    gate.setPanicSilent(true)
    expect(gate.drainAmbient(clock)).toEqual([])
    expect(gate.listEscalations('sess-1', { includeSuspended: false })).toEqual([])
    const suspendedItems = gate.listEscalations('sess-1')
    expect(suspendedItems).toHaveLength(16)
    expect(suspendedItems.every(item => item.suspended)).toBe(true)

    // Raising another escalation during panic-silent preserves it as suspended
    const duringPanic = gate.raiseEscalation({
      sessionId: 'sess-2',
      kind: 'background-failure',
      title: '后台构建失败需决策',
    })
    expect(duringPanic.suspended).toBe(true)

    // Lifting panic-silent restores readability with suspended=false
    gate.setPanicSilent(false)
    expect(gate.listEscalations('sess-1').every(item => !item.suspended)).toBe(true)
    expect(gate.listEscalations('sess-2')).toHaveLength(1)
    expect(gate.listEscalations('sess-2')[0]?.suspended).toBe(false)

    // Acknowledge single escalation
    expect(gate.acknowledgeEscalation(duringPanic.id)).toBe(true)
    expect(gate.acknowledgeEscalation(duringPanic.id)).toBe(false)
    expect(gate.listEscalations('sess-2')).toEqual([])

    // Clear entire session bucket
    expect(gate.clearSessionEscalations('sess-1')).toBe(16)
    expect(gate.clearSessionEscalations('sess-1')).toBe(0)
    expect(gate.listEscalations()).toEqual([])

    expect(events.some(e => e.action === 'panic-silent-changed' && e.panicSilent)).toBe(true)
    expect(events.some(e => e.action === 'panic-silent-changed' && !e.panicSilent)).toBe(true)
    expect(events.some(e => e.action === 'acknowledged' && e.escalationId === duringPanic.id)).toBe(true)
    expect(events.some(e => e.action === 'cleared' && e.sessionId === 'sess-1')).toBe(true)
  })

  it('provides ctx.avenloAttentionGate from avenlo-companion plugin and broadcasts avenlo/attention-escalation-changed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-attention-gate-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-attention-gate-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const observed: AttentionEscalationChangedEvent[] = []
    await ctx.plugin({
      name: 'attention-gate-listener-probe',
      apply(subCtx) {
        subCtx.on('avenlo/attention-escalation-changed', (event) => {
          observed.push(event)
        }, { global: true })
      },
    })

    const gate = ctx.avenloAttentionGate
    expect(gate).toBeDefined()

    const esc = gate.raiseEscalation({
      sessionId: 'sess-host',
      kind: 'mandate-expired',
      title: '授权过期',
    })
    ctx.emit('avenlo/panic-silent', true)
    expect(gate.listEscalations('sess-host')[0]?.suspended).toBe(true)
    ctx.emit('avenlo/panic-silent', false)
    expect(gate.listEscalations('sess-host')[0]?.suspended).toBe(false)
    expect(gate.acknowledgeEscalation(esc.id)).toBe(true)

    expect(observed.map(item => item.action)).toEqual([
      'raised',
      'panic-silent-changed',
      'panic-silent-changed',
      'acknowledged',
    ])
  })

  it('exposes listEscalations/acknowledgeEscalation on CompanionUiRemote safely and triggers watchSettingsChanges', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-attention-remote-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-attention-remote-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    // 1. Safe fallback when avenloAttentionGate is NOT mounted
    const bareCtx = new Context()
    cleanups.push(() => bareCtx.fiber.dispose())
    const bareLifetime = new AbortController()
    const bareStore = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    cleanups.push(async () => { bareLifetime.abort(); bareStore.dispose() })
    const bareOwnerCtx = bareCtx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as never })
    const bareRemote = new CompanionUiRemote(bareOwnerCtx, bareStore, bareLifetime.signal)
    const sig = new AbortController().signal
    await expect(bareRemote.listEscalations('sess-none', sig)).resolves.toEqual([])
    await expect(bareRemote.acknowledgeEscalation('esc-missing', sig)).resolves.toBe(false)

    // 2. Full flow with avenlo-companion plugin mounted
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const ownerRemote = ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } } } as never,
    }).avenloCompanionUi
    const watchController = new AbortController()
    cleanups.push(async () => { watchController.abort() })
    const stream = ownerRemote.watchSettingsChanges(watchController.signal)[Symbol.asyncIterator]()
    const initial = await stream.next()
    expect(initial.done).toBe(false)

    const nextRevPromise = stream.next()
    const escA = ctx.avenloAttentionGate.raiseEscalation({
      sessionId: 'sess-a',
      kind: 'permission-blocked',
      title: '需要确认文件写入权限',
      detail: '目标路径位于受保护目录',
      severity: 'warning',
    })
    ctx.avenloAttentionGate.raiseEscalation({
      sessionId: 'sess-b',
      kind: 'mandate-expired',
      title: '另一会话的升级项',
      severity: 'critical',
    })
    const raisedRev = await nextRevPromise
    expect(raisedRev.done).toBe(false)
    expect(Number(raisedRev.value)).toBeGreaterThan(Number(initial.value))

    const listA = await ownerRemote.listEscalations('sess-a', sig)
    expect(listA).toHaveLength(1)
    expect(listA[0]?.id).toBe(escA.id)
    expect(listA[0]?.title).toBe('需要确认文件写入权限')
    expect(listA[0]?.detail).toBe('目标路径位于受保护目录')

    const ackRevPromise = stream.next()
    await expect(ownerRemote.acknowledgeEscalation(escA.id, sig)).resolves.toBe(true)
    const ackRev = await ackRevPromise
    expect(ackRev.done).toBe(false)
    expect(Number(ackRev.value)).toBeGreaterThan(Number(raisedRev.value))
    await expect(ownerRemote.listEscalations('sess-a', sig)).resolves.toEqual([])
    await expect(ownerRemote.acknowledgeEscalation(escA.id, sig)).resolves.toBe(false)
  })

  it('enforces tighten-only caller overrides on maxDailyNotices/minGapMs and always blocks proactivity <= 0', () => {
    let clock = Date.UTC(2026, 3, 12, 10, 0, 0)
    const gate = new AttentionGate({
      now: () => clock,
      maxDailyNotices: 4,
      minGapMs: 20 * 60_000,
      readProactivity: () => 0,
    })
    // proactivity === 0 is ALWAYS blocked even if caller omits proactivity and sets minProactivity: 0
    expect(gate.canEmitAmbient('ambient-checkin', clock, { minProactivity: 0 })).toBe(false)

    const activeGate = new AttentionGate({
      now: () => clock,
      maxDailyNotices: 4,
      minGapMs: 20 * 60_000,
      readProactivity: () => 80,
    })
    activeGate.recordAmbientEmitted('c1', clock)
    // Caller requesting looser minGapMs (5m < host 20m) MUST NOT bypass host 20m gap
    clock += 10 * 60_000
    expect(activeGate.canEmitAmbient('c2', clock, { minGapMs: 5 * 60_000, maxDailyNotices: 12 })).toBe(false)
    // Caller requesting tighter minGapMs (30m > host 20m) tightens cleanly
    clock += 15 * 60_000
    expect(activeGate.canEmitAmbient('c2', clock, { minGapMs: 30 * 60_000 })).toBe(false)
    expect(activeGate.canEmitAmbient('c2', clock, { minGapMs: 20 * 60_000 })).toBe(true)

    // Caller requesting looser maxDailyNotices (12 > host 4) MUST NOT exceed host ceiling 4
    activeGate.recordAmbientEmitted('c2', clock)
    clock += 25 * 60_000
    activeGate.recordAmbientEmitted('c3', clock)
    clock += 25 * 60_000
    activeGate.recordAmbientEmitted('c4', clock)
    clock += 25 * 60_000
    expect(activeGate.canEmitAmbient('c5', clock, { maxDailyNotices: 12 })).toBe(false)
  })

  it('bounds lastAmbientByCategory (64) and escalationsByBucket (256) under unbounded churn', () => {
    const clock = Date.UTC(2026, 3, 12, 10, 0, 0)
    const gate = new AttentionGate({
      now: () => clock,
      maxDailyNotices: 200,
      minGapMs: 0,
      categoryCooldownMs: 60_000,
      readProactivity: () => 80,
    })

    for (let i = 0; i < 100; i += 1) {
      gate.recordAmbientEmitted(`cat-${i}`, clock)
    }
    // cat-0 was evicted once size exceeded 64, whereas cat-99 remains in cooldown.
    expect(gate.canEmitAmbient('cat-0', clock + 1_000)).toBe(true)
    expect(gate.canEmitAmbient('cat-99', clock + 1_000)).toBe(false)

    for (let i = 0; i < 300; i += 1) {
      gate.raiseEscalation({
        sessionId: `sess-bound-${i}`,
        kind: 'notice',
        title: `Title ${i}`,
      })
    }
    // Bucket cap is 256: oldest buckets evicted, newest preserved.
    expect(gate.listEscalations('sess-bound-0')).toEqual([])
    expect(gate.listEscalations('sess-bound-299')).toHaveLength(1)
  })

  it('preserves explicit id/expiresAt across enqueueAmbient and isolates replanAmbient with optional channel filter', () => {
    let clock = Date.UTC(2026, 3, 12, 12, 0, 0)
    const gate = new AttentionGate({
      now: () => clock,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })

    const petCandidate = gate.enqueueAmbient({
      id: 'pet-cand-1',
      category: 'pet:diary',
      dedupeKey: 'pet-diary-1',
      text: 'pet diary ready',
      createdAt: clock,
      expiresAt: clock + 120_000,
      ttlMs: 120_000,
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
    })
    const compCandidate = gate.enqueueAmbient({
      id: 'comp-cand-1',
      category: 'companion:checkin',
      dedupeKey: 'comp-checkin-1',
      text: 'companion checkin ready',
      createdAt: clock,
      expiresAt: clock + 120_000,
      ttlMs: 120_000,
      contextFingerprint: 'coding:vscode',
      requireWorkflowBoundary: true,
    })

    expect(petCandidate?.id).toBe('pet-cand-1')
    expect(petCandidate?.expiresAt).toBe(clock + 120_000)
    expect(compCandidate?.id).toBe('comp-cand-1')
    expect(compCandidate?.expiresAt).toBe(clock + 120_000)

    // Advance past half TTL and replan ONLY `pet:*` under a shifted context fingerprint:
    // `pet-cand-1` is withdrawn, while `comp-cand-1` remains untouched in `ambientPool`.
    clock += 70_000
    const plan = gate.replanAmbient(
      {
        fingerprint: 'video:chrome',
        inDeepFlow: false,
        atWorkflowBoundary: true,
        nowMs: clock,
      },
      candidate => candidate.category.startsWith('pet:'),
    )
    expect(plan.withdrawn.map(item => item.id)).toEqual(['pet-cand-1'])
    expect(plan.deliver).toEqual([])
    expect(plan.held).toEqual([])

    const remaining = gate.drainAmbient(clock)
    expect(remaining.map(item => item.id)).toEqual(['comp-cand-1'])
    expect(remaining[0]?.expiresAt).toBe(Date.UTC(2026, 3, 12, 12, 2, 0))

    // Re-enqueuing `comp-cand-1` with its original createdAt/expiresAt MUST keep exact `expiresAt`.
    const requeued = gate.enqueueAmbient({
      id: remaining[0]!.id,
      category: remaining[0]!.category,
      dedupeKey: remaining[0]!.dedupeKey,
      text: remaining[0]!.text,
      createdAt: remaining[0]!.createdAt,
      expiresAt: remaining[0]!.expiresAt,
      ttlMs: Math.max(1, remaining[0]!.expiresAt - remaining[0]!.createdAt),
    })
    expect(requeued?.id).toBe('comp-cand-1')
    expect(requeued?.expiresAt).toBe(Date.UTC(2026, 3, 12, 12, 2, 0))
  })
})
