import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BudgetLedger, DEFAULT_BACKGROUND_TOKEN_BUDGET } from '../src/budget-ledger.ts'
import { DEFAULT_LIVENESS_TTL_MS, MemoryCodeLivenessChecker } from '../src/code-grounding.ts'
import { closeCoreDb, openCoreDb } from '../src/core-db.ts'
import { memoryId } from '../src/durable.ts'
import { DEFAULT_IDLE_L1_BUDGET_MS, MemoryIdleScheduler } from '../src/idle-scheduler.ts'
import { ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { SemanticIndex, type SemanticCandidate } from '../src/semantic.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCodeRecord(id: string, anchoredPaths: readonly string[]): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text: `锚定记录 ${id}`,
    source: { sessionId: SessionId('sess-idle'), seqs: [1], detail: 'test', nature: 'reported' },
    scope: { kind: 'workspace', workspaceId: 'ws-idle' as WorkspaceId },
    domain: 'project',
    kind: 'convention',
    anchoredPaths,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      closeCoreDb(dir)
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('MemoryIdleScheduler (L0-L3 preemptible cooperative scheduling)', () => {
  it('runs tiers in strict L0 -> L1 -> L2 -> L3 order and deduplicates scheduleL0 by id', async () => {
    const order: string[] = []
    const ledger = new BudgetLedger({ inMemoryOnly: true })
    ledger.grant('idle-order-win', 10_000, 10_000, 'seed')
    const scheduler = new MemoryIdleScheduler({
      defaultMaxL1Ms: DEFAULT_IDLE_L1_BUDGET_MS,
      budgetLedger: ledger,
      budgetWindow: 'idle-order-win',
    })

    scheduler.register({ id: 'l3-enrich', tier: 'L3', run: () => { order.push('L3:enrich') } })
    scheduler.register({ id: 'l2-embed', tier: 'L2', run: () => { order.push('L2:embed') } })
    scheduler.register({ id: 'l1-maint', tier: 'L1', run: () => { order.push('L1:maint') } })
    scheduler.register({ id: 'l0-reg', tier: 'L0', run: () => { order.push('L0:reg') } })
    scheduler.scheduleL0('l0-flush', () => { order.push('L0:stale') })
    scheduler.scheduleL0('l0-flush', () => { order.push('L0:latest') })

    expect(scheduler.pendingL0Count()).toBe(1)
    const summary = await scheduler.runIdleTick()
    expect(order).toEqual(['L0:latest', 'L0:reg', 'L1:maint', 'L2:embed', 'L3:enrich'])
    expect(summary.ranL0).toEqual(['l0-flush', 'l0-reg'])
    expect(summary.ranL1).toEqual(['l1-maint'])
    expect(summary.ranL2).toEqual(['l2-embed'])
    expect(summary.ranL3).toEqual(['l3-enrich'])
    expect(summary.preempted).toBe(false)
    expect(scheduler.pendingL0Count()).toBe(0)
    await scheduler.dispose()
  })

  it('slices L1 tasks strictly within <= 8ms/tick budget and resumes fairly on the next tick', async () => {
    let clockMs = 0
    const ran: string[] = []
    const scheduler = new MemoryIdleScheduler({
      defaultMaxL1Ms: 8,
      hrNow: () => clockMs,
    })

    scheduler.register({ id: 'l1-a', tier: 'L1', run: () => { ran.push('l1-a'); clockMs += 5 } })
    scheduler.register({ id: 'l1-b', tier: 'L1', run: () => { ran.push('l1-b'); clockMs += 5 } })
    scheduler.register({ id: 'l1-c', tier: 'L1', run: () => { ran.push('l1-c'); clockMs += 4 } })
    scheduler.register({ id: 'l2-after', tier: 'L2', run: () => { ran.push('l2-after') } })

    const tick1 = await scheduler.runIdleTick()
    expect(tick1.ranL1).toEqual(['l1-a', 'l1-b'])
    expect(tick1.l1BudgetExceeded).toBe(true)
    expect(tick1.l1ElapsedMs).toBe(10)
    expect(tick1.ranL2).toEqual([])

    const tick2 = await scheduler.runIdleTick()
    expect(tick2.ranL1).toEqual(['l1-c', 'l1-a'])
    expect(tick2.l1BudgetExceeded).toBe(true)
    expect(tick2.l1ElapsedMs).toBe(9)
    expect(tick2.ranL2).toEqual([])

    const tick3 = await scheduler.runIdleTick({ maxL1Ms: 20 })
    expect(tick3.ranL1).toEqual(['l1-b', 'l1-c', 'l1-a'])
    expect(tick3.l1BudgetExceeded).toBe(false)
    expect(tick3.ranL2).toEqual(['l2-after'])
    expect(ran).toEqual(['l1-a', 'l1-b', 'l1-c', 'l1-a', 'l1-b', 'l1-c', 'l1-a', 'l2-after'])
    await scheduler.dispose()
  })

  it('immediately preempts active L2/L3 AbortSignal on notifyTurnStart while flushL0 still drains', async () => {
    const scheduler = new MemoryIdleScheduler()
    let l2Signal: AbortSignal | undefined
    let l3Ran = false
    let l0DrainedDuringTurn = false

    const started = Promise.withResolvers<undefined>()
    const finishL2 = Promise.withResolvers<undefined>()

    scheduler.register({
      id: 'l2-slow',
      tier: 'L2',
      run: async (ctx) => {
        l2Signal = ctx.signal
        started.resolve(undefined)
        await new Promise<undefined>((resolve) => {
          ctx.signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
          void finishL2.promise.then(() => { resolve(undefined) })
        })
      },
    })
    scheduler.register({ id: 'l3-blocked', tier: 'L3', run: () => { l3Ran = true } })

    const tickPromise = scheduler.runIdleTick()
    await started.promise
    expect(l2Signal?.aborted).toBe(false)

    scheduler.notifyTurnStart()
    expect(scheduler.isTurnActive()).toBe(true)
    expect(l2Signal?.aborted).toBe(true)

    const summary = await tickPromise
    expect(summary.preempted).toBe(true)
    expect(summary.turnActive).toBe(true)
    expect(summary.ranL2).toEqual([])
    expect(l3Ran).toBe(false)

    scheduler.scheduleL0('l0-urgent', () => { l0DrainedDuringTurn = true })
    await scheduler.flushL0()
    expect(l0DrainedDuringTurn).toBe(true)

    const blockedTick = await scheduler.runIdleTick()
    expect(blockedTick.turnActive).toBe(true)
    expect(blockedTick.ranL1).toEqual([])
    expect(blockedTick.ranL2).toEqual([])
    expect(blockedTick.ranL3).toEqual([])

    finishL2.resolve(undefined)
    await scheduler.dispose()
  })

  it('uses unref() timers on notifyTurnIdle and flushes pending L0 cleanly on dispose', async () => {
    const realSetTimeout = globalThis.setTimeout
    let unrefCalled = 0
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, ms) => {
      const handle = realSetTimeout(handler, ms)
      const origUnref = handle.unref.bind(handle)
      handle.unref = () => {
        unrefCalled += 1
        return origUnref()
      }
      return handle
    })
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')

    const scheduler = new MemoryIdleScheduler({ idleDelayMs: 60_000 })
    let flushedOnDispose = false
    scheduler.scheduleL0('l0-final', () => { flushedOnDispose = true })

    scheduler.notifyTurnIdle()
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(unrefCalled).toBe(1)

    await scheduler.dispose()
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(flushedOnDispose).toBe(true)
    expect(scheduler.isDisposed()).toBe(true)
  })

  it('gates L3 tasks via BudgetLedger and verifies DEFAULT_BACKGROUND_TOKEN_BUDGET === 150_000', async () => {
    expect(DEFAULT_BACKGROUND_TOKEN_BUDGET).toBe(150_000)

    const ledger = new BudgetLedger({ inMemoryOnly: true })
    ledger.grant('idle-l3-win', 1_500, 1_500, 'seed')

    const ran: string[] = []
    const scheduler = new MemoryIdleScheduler({ budgetLedger: ledger, budgetWindow: 'idle-l3-win' })
    scheduler.register({ id: 'l3-small', tier: 'L3', estimatedTokenCost: 1_000, run: () => { ran.push('l3-small') } })
    scheduler.register({ id: 'l3-too-big', tier: 'L3', estimatedTokenCost: 1_000, run: () => { ran.push('l3-too-big') } })

    const summary = await scheduler.runIdleTick()
    expect(summary.ranL3).toEqual(['l3-small'])
    expect(summary.skippedBudgetL3).toEqual(['l3-too-big'])
    expect(ran).toEqual(['l3-small'])
    expect(ledger.getBudgetSnapshot('idle-l3-win').windows[0]).toMatchObject({
      granted: 1_500,
      used: 1_000,
      remaining: 500,
    })
    await scheduler.dispose()
  })

  it('fails closed on L3 when no budgetLedger is configured and skips L2/L3 when a single L1 task exceeds 8ms', async () => {
    let clockMs = 0
    const ran: string[] = []
    const scheduler = new MemoryIdleScheduler({ defaultMaxL1Ms: 8, hrNow: () => clockMs })

    // 1. Without budgetLedger, L3 MUST fail closed even when L1 does not exceed budget
    scheduler.register({ id: 'l3-no-ledger', tier: 'L3', run: () => { ran.push('l3-no-ledger') } })
    const noLedgerSummary = await scheduler.runIdleTick()
    expect(noLedgerSummary.ranL3).toEqual([])
    expect(noLedgerSummary.skippedBudgetL3).toEqual(['l3-no-ledger'])
    expect(ran).toEqual([])

    // 2. Single L1 task taking >= 8ms (executedCount === ordered.length) MUST skip L2 and L3 in the same tick
    const ledger = new BudgetLedger({ inMemoryOnly: true })
    ledger.grant('l1-cap-win', 10_000, 10_000, 'seed')
    const capScheduler = new MemoryIdleScheduler({
      defaultMaxL1Ms: 8,
      hrNow: () => clockMs,
      budgetLedger: ledger,
      budgetWindow: 'l1-cap-win',
    })
    capScheduler.register({ id: 'l1-only-heavy', tier: 'L1', run: () => { ran.push('l1-only-heavy'); clockMs += 10 } })
    capScheduler.register({ id: 'l2-skipped', tier: 'L2', run: () => { ran.push('l2-skipped') } })
    capScheduler.register({ id: 'l3-skipped', tier: 'L3', run: () => { ran.push('l3-skipped') } })

    const capSummary = await capScheduler.runIdleTick()
    expect(capSummary.ranL1).toEqual(['l1-only-heavy'])
    expect(capSummary.l1BudgetExceeded).toBe(true)
    expect(capSummary.l1ElapsedMs).toBe(10)
    expect(capSummary.ranL2).toEqual([])
    expect(capSummary.ranL3).toEqual([])
    expect(ran).toEqual(['l1-only-heavy'])

    // 3. L1 task receives a turn-abortable AbortSignal that aborts immediately on notifyTurnStart
    let l1Signal: AbortSignal | undefined
    const l1Started = Promise.withResolvers<undefined>()
    const l1Done = Promise.withResolvers<undefined>()
    const abortScheduler = new MemoryIdleScheduler({ defaultMaxL1Ms: 8 })
    abortScheduler.register({
      id: 'l1-abortable',
      tier: 'L1',
      run: async (ctx) => {
        l1Signal = ctx.signal
        l1Started.resolve(undefined)
        await new Promise<undefined>((resolve) => {
          ctx.signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
          void l1Done.promise.then(() => { resolve(undefined) })
        })
      },
    })
    const l1Tick = abortScheduler.runIdleTick()
    await l1Started.promise
    expect(l1Signal?.aborted).toBe(false)
    abortScheduler.notifyTurnStart()
    expect(l1Signal?.aborted).toBe(true)
    const abortSummary = await l1Tick
    expect(abortSummary.preempted).toBe(true)
    l1Done.resolve(undefined)

    await scheduler.dispose()
    await capScheduler.dispose()
    await abortScheduler.dispose()
  })

  it('stops synchronously via store.close() without firing dangling async L0 callbacks against closed DB handles', async () => {
    const dir = makeTempDir('avenlo-store-close-sync-')
    const store = await MemoryStore.open(dir)
    const events: string[] = []
    let asyncTouchedClosedDb = false

    store.scheduleL0('l0-sync', () => {
      events.push(`sync:closed=${String(store.getRuntimeDb().isClosed())}`)
    })
    store.scheduleL0('l0-async', async () => {
      await Promise.resolve()
      if (store.getRuntimeDb().isClosed()) asyncTouchedClosedDb = true
      events.push('async-ran')
    })

    // Synchronous close must run sync L0 BEFORE closing DB and never run dangling async L0 after DB close
    store.close()
    await Promise.resolve()
    await new Promise<void>(resolve => setTimeout(resolve, 15))

    expect(events).toEqual(['sync:closed=false'])
    expect(asyncTouchedClosedDb).toBe(false)
    expect(store.getRuntimeDb().isClosed()).toBe(true)
  })
})

describe('Opt R4A component invariants (semantic, prospective-memory, code-grounding)', () => {
  it('bounds SemanticIndex.recall(..., { readOnly: true }) to query-only (<=1 embedding), exposes pending backfill IDs, and gates cloud warm()', async () => {
    const index = new SemanticIndex()
    const warmCandidate: SemanticCandidate = { id: 'warm-1', revision: 'r1', text: 'gateway tls certificate pinning' }
    const candidates: SemanticCandidate[] = [
      warmCandidate,
      { id: 'cold-1', revision: 'r1', text: 'database migration lock policy' },
      { id: 'cold-2', revision: 'r1', text: 'observability metrics sampling rule' },
    ]

    await index.warm([warmCandidate], {
      fingerprint: 'fp-r4',
      embedBatch: async texts => texts.map(() => [1, 0]),
      signal: new AbortController().signal,
      isCurrent: () => true,
    })

    const embeddedTexts: string[] = []
    const recall = await index.recall(candidates, 'gateway tls', {
      fingerprint: 'fp-r4',
      embedBatch: async (texts) => {
        embeddedTexts.push(...texts)
        return texts.map(() => [1, 0])
      },
      limit: 5,
      keywordIds: ['warm-1', 'cold-1'],
      signal: new AbortController().signal,
      isCurrent: () => true,
      readOnly: true,
    })

    expect(embeddedTexts).toEqual(['gateway tls'])
    expect(recall.mode).toBe('hybrid-partial')
    expect(recall.embedded).toBe(1)
    expect(recall.missing).toBe(2)
    expect(index.getPendingBackfillIds()).toEqual([memoryId('cold-1'), memoryId('cold-2')])

    // Cloud warm() gates through BudgetLedger
    const exhaustedLedger = new BudgetLedger({ inMemoryOnly: true })
    exhaustedLedger.grant('cloud-warm-win', 1, 1, 'tiny')
    const deniedCalls: string[][] = []
    const deniedWarmed = await index.warm(candidates, {
      fingerprint: 'fp-r4',
      embedBatch: async (texts) => {
        deniedCalls.push([...texts])
        return texts.map(() => [0.8, 0.6])
      },
      signal: new AbortController().signal,
      isCurrent: () => true,
      isCloudProvider: true,
      budgetLedger: exhaustedLedger,
      budgetWindow: 'cloud-warm-win',
    })
    expect(deniedWarmed).toBe(0)
    expect(deniedCalls).toHaveLength(0)

    const fundedLedger = new BudgetLedger({ inMemoryOnly: true })
    fundedLedger.grant('cloud-warm-ok', 50_000, 50_000, 'funded')
    const warmed = await index.warm(candidates, {
      fingerprint: 'fp-r4',
      embedBatch: async texts => texts.map(() => [0.8, 0.6]),
      signal: new AbortController().signal,
      isCurrent: () => true,
      isCloudProvider: true,
      budgetLedger: fundedLedger,
      budgetWindow: 'cloud-warm-ok',
    })
    expect(warmed).toBe(2)
    expect(index.getPendingBackfillIds()).toEqual([])
    expect(fundedLedger.getBudgetSnapshot('cloud-warm-ok').windows[0]?.used).toBeGreaterThan(0)
  })

  it('defers prospective-memory fired persistence on hot pre-step and flushes durably via L0 / close()', async () => {
    const dir = makeTempDir('avenlo-pros-defer-')
    const coreDb = openCoreDb(dir)
    const store = new ProspectiveMemoryStore(dir, { coreDb })
    const trigger = await store.add({
      triggerType: 'topic_mention',
      condition: '周报',
      actionPrompt: '加上性能指标',
      cadence: 'once',
    })

    const txSpy = vi.spyOn(coreDb, 'withImmediateTx')
    const firstMatches = await store.matchAndMarkFired(
      { userText: '今天开始写周报', nowIso: '2026-06-01T10:00:00.000Z' },
      { deferPersist: true },
    )
    expect(firstMatches).toHaveLength(1)
    expect(firstMatches[0]?.trigger.status).toBe('fired')
    expect(firstMatches[0]?.trigger.fireCount).toBe(1)
    expect(txSpy).toHaveBeenCalledTimes(0)
    expect(store.hasPendingFired()).toBe(true)
    expect(store.getPendingFiredIds()).toEqual([trigger.id])

    // Second match before flush sees in-memory fired status immediately (no double-fire!)
    const secondMatches = await store.matchAndMarkFired(
      { userText: '继续写周报', nowIso: '2026-06-01T10:01:00.000Z' },
      { deferPersist: true },
    )
    expect(secondMatches).toEqual([])
    expect(txSpy).toHaveBeenCalledTimes(0)

    // L0 flush persists durably in one immediate tx
    const scheduler = new MemoryIdleScheduler()
    scheduler.scheduleL0('prospective-flush', async () => {
      await store.flushPendingFired()
    })
    await scheduler.flushL0()
    expect(txSpy).toHaveBeenCalledTimes(1)
    expect(store.hasPendingFired()).toBe(false)

    // Reopen fresh store to verify durability in SQLite
    const reopened = new ProspectiveMemoryStore(dir, { coreDb })
    const persisted = reopened.list().find(item => item.id === trigger.id)
    expect(persisted?.status).toBe('fired')
    expect(persisted?.fireCount).toBe(1)
    await scheduler.dispose()
  })

  it('uses 30s default TTL in MemoryCodeLivenessChecker, supports refreshLivenessAsync, and detects immediate file deletion', async () => {
    expect(DEFAULT_LIVENESS_TTL_MS).toBe(30_000)

    const wsRoot = makeTempDir('avenlo-code-r4-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })
    const fileA = join(srcDir, 'alpha.ts')
    writeFileSync(fileA, 'export const a = 1\n', 'utf8')

    const recA = makeCodeRecord('rec-alpha', ['src/alpha.ts'])
    const checker = new MemoryCodeLivenessChecker()

    const refreshed = await checker.refreshLivenessAsync([recA], wsRoot)
    expect(refreshed).toEqual({ checkedPaths: 1, livePaths: 1, driftedPaths: 0, aborted: false })
    expect(checker.checkRecord(recA, wsRoot).state).toBe('live')

    // Immediate deletion inside 30s TTL MUST still be caught live (0% stale drift!)
    rmSync(fileA)
    expect(checker.checkRecord(recA, wsRoot)).toEqual({
      state: 'drifted',
      missingPaths: ['src/alpha.ts'],
    })

    // Recreate + invalidateWorkspace + forceFresh
    writeFileSync(fileA, 'export const a = 2\n', 'utf8')
    checker.invalidateWorkspace(wsRoot)
    expect(checker.checkRecord(recA, wsRoot, Date.now(), undefined, { forceFresh: true }).state).toBe('live')

    // Aborted refresh returns cleanly without probing
    const aborted = new AbortController()
    aborted.abort()
    const abortedRes = await checker.refreshLivenessAsync([recA], wsRoot, { signal: aborted.signal })
    expect(abortedRes).toEqual({ checkedPaths: 0, livePaths: 0, driftedPaths: 0, aborted: true })
  })
})
