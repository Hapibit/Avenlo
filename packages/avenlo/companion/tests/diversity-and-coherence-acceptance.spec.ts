import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import * as companion from '../src/index.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { computeAmbientNow } from '../src/ambient.ts'
import { HomeBodyStore } from '../src/body-store.ts'
import { renderExpressionContext } from '../src/context.ts'
import {
  buildExpressionSemanticFingerprint,
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
} from '../src/kv-cache-shield.ts'
import { builtinDayPlan, builtinLifeSource, defaultLifeSettings, defaultSchedule } from '../src/life.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  const runtime = request.messages.findLast(
    message => message.role === 'user' && message.source?.kind === 'runtime-context',
  )
  return runtime?.content.map(block => (block.type === 'text' ? block.text : '')).join('') ?? ''
}

describe('Companion Diversity & Persona Coherence Acceptance Suite', () => {
  it('delivers multi-day schedule diversity and multi-location spread while preserving defaultSchedule/builtinDayPlan invariants', async () => {
    const dir = await makeTempDir('avenlo-r2-acc-sched-')
    const bodyStore = await HomeBodyStore.open(dir)

    // Preserve defaultSchedule invariants
    const schedule = defaultSchedule()
    expect(schedule.wakeHour).toBe(8)
    expect(schedule.sleepHour).toBe(23)
    expect(schedule.blocks).toHaveLength(7)

    // 7 consecutive days (Mon 2026-11-23 .. Sun 2026-11-29)
    const dates = [
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
    ] as const
    const now = new Date(2026, 10, 23, 10, 0, 0).getTime()
    const plans = dates.map(date => builtinDayPlan(date, now))

    const allLocations = new Set<string>()
    const allActivities = new Set<string>()

    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i]!
      expect(plan.source).toBe('builtin-default')
      expect(plan.items.length).toBeGreaterThanOrEqual(8)
      expect(plan.items.length).toBeLessThanOrEqual(10)
      expect(plan.items[0]?.start).toBe('00:00')
      expect(plan.items.at(-1)?.end).toBe('24:00')

      const isWeekend = i >= 5
      if (isWeekend) {
        expect(plan.dayType).toBe('周末松弛日常')
        expect(plan.items[0]).toMatchObject({ start: '00:00', end: '08:30', activity: '夜间睡眠' })
      } else {
        expect(plan.dayType).toBe('工作日日常')
        expect(plan.items[0]).toMatchObject({ start: '00:00', end: '08:00', activity: '夜间睡眠' })
        expect(plan.items.at(-1)).toMatchObject({ start: '23:00', end: '24:00', activity: '夜间休息' })
      }

      if (i > 0) {
        expect(plan.title).not.toBe(plans[i - 1]!.title)
      }

      for (const item of plan.items) {
        if (item.activity !== '夜间睡眠' && item.activity !== '夜间休息') {
          allLocations.add(item.location)
          allActivities.add(item.activity)
        }
      }
    }

    // Must break free from monolithic '虚拟小屋'
    expect(allLocations.size).toBeGreaterThanOrEqual(3)
    expect(allActivities.size).toBeGreaterThanOrEqual(8)

    // computeAmbientNow across consecutive days reflects multi-location & intra-slot stability
    const overview = {
      settings: defaultLifeSettings(),
      diary: [],
      reviews: [],
      promises: [],
      schedule: { ...defaultSchedule(), source: builtinLifeSource },
      today: null,
      tomorrow: null,
      history: [],
    }
    const ambientLocations = new Set<string>()
    for (let d = 0; d < 7; d += 1) {
      const dayStr = dates[d]!
      const morning = new Date(2026, 10, 23 + d, 10, 15, 0).getTime()
      const afternoon = new Date(2026, 10, 23 + d, 15, 15, 0).getTime()
      const bodyMorning = bodyStore.overview('2026-11', dayStr, { hunger: 0.2, thirst: 0.2, sleepiness: 0.1 }, defaultSchedule())
      const ambM = computeAmbientNow(overview, bodyMorning, morning)
      const ambMStable = computeAmbientNow(overview, bodyMorning, morning + 10 * 60_000)
      expect(ambM).toEqual(ambMStable)
      const ambA = computeAmbientNow(overview, bodyMorning, afternoon)
      ambientLocations.add(ambM.location)
      ambientLocations.add(ambA.location)
    }
    expect(ambientLocations.size).toBeGreaterThanOrEqual(2)
  })

  it('maintains sharedMemoryCount parity between prompt expression context and relationship summary RPC', async () => {
    const home = await makeTempDir('avenlo-r2-acc-rel-')
    vi.stubEnv('DSH_HOME', home)

    // Pre-seed body intimacy near the acquaintance (<20) / warming (>=20) boundary:
    // intimacy = 200 / 400 * 25 = 12.5 (score 13); +10 SQLite memories (+8) + 1 active day (+1.5) -> score 22 (warming)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const bodyStore = await HomeBodyStore.open(dbPath)
    const now = Date.now()
    await bodyStore.update({ intimacy: 200, firstMetAt: now }, new AbortController().signal)
    const oldIso = new Date(now - 20 * 86_400_000).toISOString()
    const seedDb = openCompanionCoreDb(dbPath)
    seedDb.withImmediateTx((_db, prepare) => {
      const ins = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      for (let idx = 0; idx < 10; idx += 1) {
        ins.run(`mem-${idx}`, `共同记忆条目 ${idx}`, idx + 1, oldIso, JSON.stringify({ id: `mem-${idx}`, createdAt: oldIso }))
      }
    })
    seedDb.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('rel-parity-root'), { provider: 'mock', model: 'mock' })
    await ctx.plugin(companion)

    const service = ctx.get('avenloCompanion')!
    const rpcSummary = service.relationshipSummary(now)
    expect(rpcSummary.stageId).toBe('warming')
    expect(rpcSummary.stageLabel).toBe('渐生默契')

    root.followup(createUserMessage({ content: [{ type: 'text', text: '测试关系阶段同步' }], source: { kind: 'user', rpcId: 'u-rel' } }))
    await root.whenIdle()
    const exprText = runtimeContextText(adapter.requests.at(-1)!)
    expect(exprText).toContain('<companion_expression>')
    expect(exprText).toContain(`"stageLabel":"${rpcSummary.stageLabel}"`)
  })

  it('keeps neutral default renderExpressionContext empty while emitting styleCues and invalidating CompanionContextCache on non-default style/mood/body', async () => {
    const home = await makeTempDir('avenlo-r2-acc-expr-')
    vi.stubEnv('DSH_HOME', home)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(companion)

    const service = ctx.get('avenloCompanion')!
    // Fresh default snapshot -> strictly ''
    expect(renderExpressionContext(service.snapshot())).toBe('')
    // Minimal neutral baseline -> strictly ''
    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { playfulness: 50, proactivity: 50 } },
    })).toBe('')

    // Non-default style/mood/body -> non-empty with actionable styleCues
    const baseSnapshot = service.snapshot()
    const nonDefault = {
      ...baseSnapshot,
      proactivity: 20,
      persona: {
        ...baseSnapshot.persona,
        style: {
          ...baseSnapshot.persona.style,
          playfulness: 85,
          proactivity: 20,
          length: 'long' as const,
          cute: 3,
          action: 2,
          custom: '先说结论，语气像损友一样轻松',
        },
      },
      mood: {
        ...baseSnapshot.mood,
        label: '元气满满',
      },
    }
    const renderedStyle = renderExpressionContext(nonDefault)
    expect(renderedStyle).toContain('<companion_expression>')
    expect(renderedStyle).toContain('styleCues')

    // CompanionContextCache + fingerprint must invalidate when length, cute, action, custom, moodLabel, or bodyCueKey change
    const cache = new CompanionContextCache({ freezeWindowMs: DEFAULT_AMBIENT_FREEZE_WINDOW_MS, maxSessions: 8 })
    const t0 = new Date(2026, 10, 23, 14, 0, 0).getTime()

    const fp1 = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 1,
      action: 0,
      customStyle: '',
      moodLabel: '平静',
      bodyCueKey: 'normal',
    })
    const fpChangedLength = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'long',
      cute: 1,
      action: 0,
      customStyle: '',
      moodLabel: '平静',
      bodyCueKey: 'normal',
    })
    const fpChangedCute = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 3,
      action: 0,
      customStyle: '',
      moodLabel: '平静',
      bodyCueKey: 'normal',
    })
    const fpChangedCustom = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 1,
      action: 0,
      customStyle: '多用比喻',
      moodLabel: '平静',
      bodyCueKey: 'normal',
    })
    const fpChangedMood = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 1,
      action: 0,
      customStyle: '',
      moodLabel: '元气',
      bodyCueKey: 'normal',
    })
    const fpChangedBody = buildExpressionSemanticFingerprint({
      personaRevision: 1,
      moodRevision: 1,
      lifeRevision: 1,
      moodLevel: 'calm',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 1,
      action: 0,
      customStyle: '',
      moodLabel: '平静',
      bodyCueKey: 'tired',
    })

    const r1 = cache.getOrRenderExpression('s1', fp1, t0, () => 'v1')
    expect(r1.hit).toBe(false)
    expect(cache.getOrRenderExpression('s1', fp1, t0 + 10_000, () => 'stale').hit).toBe(true)

    // Urgent style edits invalidate immediately inside freeze window
    for (const [label, fp] of [
      ['length', fpChangedLength],
      ['cute', fpChangedCute],
      ['custom', fpChangedCustom],
    ] as const) {
      const res = cache.getOrRenderExpression('s1', fp, t0 + 15_000, () => `updated-${label}`)
      expect(res.hit, `expected urgent cache invalidation on ${label}`).toBe(false)
      expect(res.reason).toBe('urgent-change')
      expect(res.text).toBe(`updated-${label}`)
    }

    // Passive-decay moodLabel & bodyCueKey live in ambientKey: frozen inside freeze window, refreshed cleanly after
    cache.getOrRenderExpression('s-ambient', fp1, t0, () => 'base')
    for (const [label, fp] of [
      ['moodLabel', fpChangedMood],
      ['bodyCueKey', fpChangedBody],
    ] as const) {
      const frozen = cache.getOrRenderExpression('s-ambient', fp, t0 + 15_000, () => `stale-${label}`)
      expect(frozen.hit, `expected freeze-window hit on passive ${label}`).toBe(true)
      expect(frozen.reason).toBe('frozen-ambient')
    }
    const afterCooldown = cache.getOrRenderExpression('s-ambient', fpChangedBody, t0 + DEFAULT_AMBIENT_FREEZE_WINDOW_MS, () => 'refreshed-body')
    expect(afterCooldown.hit).toBe(false)
    expect(afterCooldown.reason).toBe('ambient-refresh')
    expect(afterCooldown.text).toBe('refreshed-body')
  })

  it('deduplicates near-duplicate activeSubjectiveInsights within the 3-item cap', async () => {
    const dir = await makeTempDir('avenlo-r2-acc-insights-')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))

    // 3 near-duplicate insights about giving intuition before math proofs + 2 distinct insights
    await store.addGrowth({
      text: '讲数学推导时偏好先给直觉再补证明',
      source: 'acc-1',
      layer: 'trait',
      stream: 'subjective_insight',
      weight: 3,
      evidenceMemoryIds: ['m1'],
    })
    await store.addGrowth({
      text: '讲数学推导时偏好先给直觉，再补证明过程！',
      source: 'acc-2',
      layer: 'pattern',
      stream: 'subjective_insight',
      weight: 2.9,
      evidenceMemoryIds: ['m2'],
    })
    await store.addGrowth({
      text: '讲数学推导时偏好先给直觉再补证明。',
      source: 'acc-3',
      layer: 'evidence',
      stream: 'subjective_insight',
      weight: 2.8,
      evidenceMemoryIds: ['m3'],
    })
    await store.addGrowth({
      text: '调试代码报错时更喜欢直接定位根因和复现命令',
      source: 'acc-4',
      layer: 'trait',
      stream: 'subjective_insight',
      weight: 2,
      evidenceMemoryIds: ['m4'],
    })
    await store.addGrowth({
      text: '周末早上常喝黑咖啡并安排两小时深度阅读',
      source: 'acc-5',
      layer: 'trait',
      stream: 'subjective_insight',
      weight: 1.5,
      evidenceMemoryIds: ['m5'],
    })

    const active = store.activeSubjectiveInsights(3)
    expect(active).toHaveLength(3)
    expect(active.filter(text => text.includes('先给直觉'))).toHaveLength(1)
    expect(active.some(text => text.includes('直接定位根因'))).toBe(true)
    expect(active.some(text => text.includes('黑咖啡'))).toBe(true)
  })
})
