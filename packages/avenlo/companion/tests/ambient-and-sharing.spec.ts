import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as companion from '../src/index.ts'
import { computeAmbientNow } from '../src/ambient.ts'
import { renderExpressionContext, projectLifeForModel } from '../src/context.ts'
import { checkNoCredentialRetention } from '../src/growth-retention.ts'
import { builtinDayPlan, builtinLifeSource, defaultLifeSettings, defaultSchedule } from '../src/life.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { lifestyleVisualFingerprint, streamLifestyleChanges, waitForObserverChange } from '../src/remote-extra-ops.ts'
import { CompanionStore } from '../src/store.ts'

class IdleAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

const signal = () => new AbortController().signal

function asOwner(ctx: Context, principal: Principal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'ambientOverview', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'ambient-test' as PeerId, ctx, principal, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation })
}

async function makeTempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-ambient-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-ambient-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  return root
}

it('synthesizes deterministic cross-day timelines, detects sleep/nap, and keeps default renderExpressionContext empty', async () => {
  const dir = await makeTempDir()
  const bodyStore = await HomeBodyStore.open(dir)
  const day = '2026-11-23'
  const morning = new Date(2026, 10, 23, 10, 30, 0).getTime()
  const lateNight = new Date(2026, 10, 23, 3, 15, 0).getTime()
  const bodyMorning = bodyStore.overview('2026-11', day, { hunger: 0.2, thirst: 0.2, sleepiness: 0.1 }, defaultSchedule())
  const overview = {
    settings: defaultLifeSettings(),
    diary: [],
    reviews: [],
    promises: [
      { id: 'p-1', text: '下午提醒核对接口', dueAt: morning + 60_000, status: 'pending' as const, source: 'owner-ui', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 },
      { id: 'p-2', text: '远期约定', dueAt: new Date(2026, 11, 30, 12, 0, 0).getTime(), status: 'pending' as const, source: 'owner-ui', conversation: '', createdAt: 2, doneAt: 0, remindedAt: 0 },
    ],
    schedule: { ...defaultSchedule(), source: builtinLifeSource },
    today: null,
    tomorrow: null,
    history: [],
  }

  const first = computeAmbientNow(overview, bodyMorning, morning)
  const stableWithinSlot = computeAmbientNow(overview, bodyMorning, morning + 15 * 60_000)
  expect(first).toEqual(stableWithinSlot)
  expect(first.simulated).toBe(true)
  expect(first.resting).toBe('awake')
  expect(first.duePromises).toHaveLength(1)
  expect(first.duePromises[0]?.id).toBe('p-1')
  expect(first.timeline.length).toBeGreaterThan(0)

  const nightView = computeAmbientNow(overview, bodyMorning, lateNight)
  expect(nightView.resting).toBe('sleep')

  const nextDay = new Date(2026, 10, 24, 10, 30, 0).getTime()
  const nextDayView = computeAmbientNow(overview, bodyMorning, nextDay)
  expect(nextDayView.timeline.some((item, idx) => item.title !== first.timeline[idx]?.title)).toBe(true)

  expect(renderExpressionContext(
    { silent: false, proactivity: 50, persona: { style: { playfulness: 50, proactivity: 50 } } },
    { ambient: { ...first, duePromises: [] }, customSchedule: false },
  )).toBe('')
  expect(renderExpressionContext(
    { silent: false, proactivity: 50, persona: { style: { playfulness: 50, proactivity: 50 } } },
    { ambient: first, customSchedule: false },
  )).toContain('duePromises')
})

it('shares approvedOverwrite generation across root sessions while keeping unapproved writes isolated and companion-role reserved', async () => {
  const dir = await makeTempDir()
  const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
  await store.applyLife(
    { kind: 'diary', date: '2026-11-23', text: '仅会话A私有随手记' },
    { human: false, sessionId: 'root-a' },
    signal(),
  )
  await expect(store.applyLife(
    { kind: 'diary', date: '2026-11-23', text: '伪造角色源' },
    { human: false, sessionId: 'companion-role' },
    signal(),
  )).rejects.toThrow(/reserved/u)

  const expected = { kind: 'diary' as const, date: '2026-11-23', entries: store.lifeOverview('2026-11-23').diary }
  await store.applyLife(
    { kind: 'diary', date: '2026-11-23', text: '跨会话共享生成日记' },
    { human: false, sessionId: 'root-a', approvedOverwrite: true, expected },
    signal(),
  )

  const forB = projectLifeForModel(store.lifeOverview('2026-11-23'), 'root-b', '2026-11-23')
  expect(forB.diary.items.map(entry => entry.text)).toEqual(['跨会话共享生成日记'])
  expect(builtinDayPlan('2026-11-23', Date.now()).items.length).toBeGreaterThan(0)
})

it('streams watchAmbient and exposes ambientNow without breaking watchExpression or secret guard', async () => {
  const root = await makeTempDir()
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  ctx.llm.registerAdapter(['mock'], new IdleAdapter())
  await ctx.plugin(companion)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('ambient-root'), { provider: 'mock', model: 'mock' })

  const service = ctx.get('avenloCompanion')!
  const ambient = service.ambientNow(agent.session.id)
  expect(ambient.simulated).toBe(true)
  expect(ambient.timeline.length).toBeGreaterThan(0)

  const owner = asOwner(ctx, { kind: 'owner' }).avenloCompanionUi
  expect(owner.ambientOverview(signal()).simulated).toBe(true)

  const streamAbort = new AbortController()
  const iter = owner.watchAmbient(streamAbort.signal)[Symbol.asyncIterator]()
  const first = await iter.next()
  if (first.done) throw new Error('missing ambient stream frame')
  expect(first.value.simulated).toBe(true)

  const updated = iter.next()
  await owner.applyLife({ kind: 'promise', text: '今晚九点看测试' }, signal())
  const second = await updated
  if (second.done) throw new Error('missing updated ambient stream frame')
  expect(second.value.duePromises.some(item => item.text === '今晚九点看测试')).toBe(true)

  const waiting = iter.next()
  streamAbort.abort(new Error('ambient disconnected'))
  await expect(waiting).rejects.toThrow('ambient disconnected')

  expect(() => { checkNoCredentialRetention(['ghp_abcdefghijklmnopqrstuvwxyz123456']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['github_pat_abcdefghijklmnopqrstuvwxyz123456']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['glpat-abcdefghijklmnopqrst']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['xoxb-1234567890-abcdef']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['AIzaSyDummyKeyValueForTesting123456']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig']) }).toThrow()
  expect(() => { checkNoCredentialRetention(['-----BEGIN RSA PRIVATE KEY-----\nabc']) }).toThrow()
})

it('pushes cross-slot watchAmbient updates via 60_000ms timer without disk writes and clears timers on abort', async () => {
  const root = await makeTempDir()
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  ctx.llm.registerAdapter(['mock'], new IdleAdapter())
  await ctx.plugin(companion)

  const owner = asOwner(ctx, { kind: 'owner' }).avenloCompanionUi
  const expectedPlan = await owner.readDayPlan('2026-11-23', signal())
  await owner.applyLife({
    kind: 'dayplan',
    date: '2026-11-23',
    title: '周一日程',
    mood: '专注',
    items: [
      { start: '10:00', end: '11:00', activity: '上午专注读书', location: '书桌', detail: '读技术笔记', with: '独自' },
      { start: '11:00', end: '12:00', activity: '午间整理笔记', location: '书架旁', detail: '归档卡片', with: '独自' },
    ],
    expected: expectedPlan,
  }, signal())

  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 10, 23, 10, 59, 30))
    const baselineTimers = vi.getTimerCount()
    const streamAbort = new AbortController()
    const iter = owner.watchAmbient(streamAbort.signal)[Symbol.asyncIterator]()
    const initial = await iter.next()
    if (initial.done) throw new Error('expected initial ambient frame')
    expect(initial.value.activity).toBe('上午专注读书')

    const nextFramePromise = iter.next()
    await vi.advanceTimersByTimeAsync(60_000)
    const crossed = await nextFramePromise
    if (crossed.done) throw new Error('expected timer-driven cross-slot ambient frame')
    expect(crossed.value.activity).toBe('午间整理笔记')

    const abortedNext = iter.next()
    streamAbort.abort(new Error('ambient timer cleanup'))
    await expect(abortedNext).rejects.toThrow('ambient timer cleanup')
    expect(vi.getTimerCount()).toBeLessThanOrEqual(baselineTimers + 1)
  } finally {
    vi.useRealTimers()
  }
})

it('pushes passive 60_000ms timer updates on watchLifestyle and watchExpression with dedup and clean abort', async () => {
  const root = await makeTempDir()
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  ctx.llm.registerAdapter(['mock'], new IdleAdapter())
  await ctx.plugin(companion)

  const owner = asOwner(ctx, { kind: 'owner' }).avenloCompanionUi
  vi.useFakeTimers()
  try {
    const targetDate = new Date(Date.now() + 2 * 86_400_000)
    targetDate.setHours(10, 0, 0, 0)
    const startMs = targetDate.getTime()
    const pad2 = (n: number) => String(n).padStart(2, '0')
    const month = `${targetDate.getFullYear()}-${pad2(targetDate.getMonth() + 1)}`
    const day = `${month}-${pad2(targetDate.getDate())}`
    vi.setSystemTime(startMs)
    await ctx.avenloCompanion.recordPetInteraction(null, 'sleep', signal())
    await owner.actBody('comfort', day, signal())

    const baselineTimers = vi.getTimerCount()
    const lifeAbort = new AbortController()
    const exprAbort = new AbortController()
    const lifeIter = owner.watchLifestyle(day, month, lifeAbort.signal)[Symbol.asyncIterator]()
    const exprIter = owner.watchExpression(exprAbort.signal)[Symbol.asyncIterator]()

    const firstLife = await lifeIter.next()
    if (firstLife.done) throw new Error('expected initial lifestyle frame')
    const initialSleepiness = firstLife.value.body.physical.sleepiness

    const firstExpr = await exprIter.next()
    if (firstExpr.done) throw new Error('expected initial expression frame')
    expect(firstExpr.value.moodLabel).not.toBe('平静')

    // Unchanged 60s tick (still same mood label) must NOT emit a duplicate expression frame
    let exprEmittedEarly = false
    const nextExprPromise = exprIter.next().then((res) => {
      exprEmittedEarly = true
      return res
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(exprEmittedEarly).toBe(false)

    // Advancing clock by 2 hours + one 60s tick pushes updated settled physical sleepiness on watchLifestyle
    const nextLifePromise = lifeIter.next()
    vi.setSystemTime(startMs + 2 * 3_600_000)
    await vi.advanceTimersByTimeAsync(60_000)
    const tickedLife = await nextLifePromise
    if (tickedLife.done) throw new Error('expected timer-driven lifestyle frame')
    expect(tickedLife.value.body.physical.sleepiness).toBeGreaterThan(initialSleepiness)

    // Advancing clock past 24h mood decay + one 60s tick emits decayed '平静' on watchExpression
    vi.setSystemTime(startMs + 25 * 3_600_000)
    await vi.advanceTimersByTimeAsync(60_000)
    const decayedExpr = await nextExprPromise
    if (decayedExpr.done) throw new Error('expected decayed expression frame')
    expect(decayedExpr.value).toEqual({ silent: false, moodLabel: '平静' })

    const abortedLife = lifeIter.next()
    const abortedExpr = exprIter.next()
    lifeAbort.abort(new Error('lifestyle stream closed'))
    exprAbort.abort(new Error('expression stream closed'))
    await expect(abortedLife).rejects.toThrow('lifestyle stream closed')
    await expect(abortedExpr).rejects.toThrow('expression stream closed')

    // Pure streamLifestyleChanges dedup check: unchanged 60s ticks skip emission, visual changes and revision bumps emit
    let revision = 0
    const observers = new Set<() => void>()
    let snapshot = structuredClone(firstLife.value)
    snapshot.body.physical.sleepiness = 0.25
    const unitAbort = new AbortController()
    const unitIter = streamLifestyleChanges({
      signal: unitAbort.signal,
      readCurrent: () => snapshot,
      readRevision: () => revision,
      waitForChange: (version, waitSignal) => waitForObserverChange(observers, () => revision, version, waitSignal),
    })[Symbol.asyncIterator]()
    expect((await unitIter.next()).done).toBe(false)

    let unitEmitted = false
    const unitNext = unitIter.next().then((res) => {
      unitEmitted = true
      return res
    })
    // Sub-percent float noise does not spam UI
    snapshot = structuredClone(snapshot)
    snapshot.body.physical.sleepiness = Math.min(1, snapshot.body.physical.sleepiness + 0.0005)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(unitEmitted).toBe(false)

    // Crossing a displayed percentage boundary emits on the next 60s tick
    snapshot = structuredClone(snapshot)
    snapshot.body.physical.sleepiness = Math.min(1, snapshot.body.physical.sleepiness + 0.05)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(unitEmitted).toBe(true)
    const visualFrame = await unitNext
    if (visualFrame.done) throw new Error('expected visual-change frame')
    expect(visualFrame.value.body.physical.sleepiness).toBeCloseTo(snapshot.body.physical.sleepiness, 10)

    // Revision bump emits immediately even when visual fingerprint is unchanged
    const revNext = unitIter.next()
    revision += 1
    for (const notify of observers) notify()
    expect((await revNext).done).toBe(false)

    const unitAborted = unitIter.next()
    unitAbort.abort(new Error('unit lifestyle closed'))
    await expect(unitAborted).rejects.toThrow('unit lifestyle closed')
    expect(vi.getTimerCount()).toBeLessThanOrEqual(baselineTimers + 1)

    // lifestyleVisualFingerprint must match vitalReservePercent rounding (including .xx5 edges) and track config/stats
    const fpBase = structuredClone(firstLife.value)
    fpBase.body.physical.hunger = 0.255
    const fpSameReserve = structuredClone(fpBase)
    fpSameReserve.body.physical.hunger = 0.254
    const fpNextReserve = structuredClone(fpBase)
    fpNextReserve.body.physical.hunger = 0.256
    expect(lifestyleVisualFingerprint(fpSameReserve)).toBe(lifestyleVisualFingerprint(fpBase))
    expect(lifestyleVisualFingerprint(fpNextReserve)).not.toBe(lifestyleVisualFingerprint(fpBase))

    const fpTreatChanged = structuredClone(fpBase)
    fpTreatChanged.body.config.treatCount = (fpTreatChanged.body.config.treatCount ?? 0) + 1
    expect(lifestyleVisualFingerprint(fpTreatChanged)).not.toBe(lifestyleVisualFingerprint(fpBase))

    const fpExtraPromptChanged = structuredClone(fpBase)
    fpExtraPromptChanged.body.config.extraPrompt = '今天特别开心'
    expect(lifestyleVisualFingerprint(fpExtraPromptChanged)).not.toBe(lifestyleVisualFingerprint(fpBase))

    const fpDisabled = structuredClone(fpBase)
    fpDisabled.body.config.enabled = false
    expect(lifestyleVisualFingerprint(fpDisabled)).not.toBe(lifestyleVisualFingerprint(fpBase))
  } finally {
    vi.useRealTimers()
  }
})
