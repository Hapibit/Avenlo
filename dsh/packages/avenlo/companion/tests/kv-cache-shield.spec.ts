import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import * as companion from '../src/index.ts'
import { executeSingleTool } from './fixtures/test-helpers.ts'
import { isPureEngineeringTurnText, renderExpressionContext, renderTutoringAffectDynamicContext } from '../src/context.ts'
import {
  COMPANION_PERSONA_STATIC_SECTION_NAME,
  COMPANION_PERSONA_STATIC_SECTION_ORDER,
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  bucketClockMinutes,
  buildExpressionSemanticFingerprint,
  buildTutoringSemanticFingerprint,
  canonicalJsonStringify,
  classifyMoodLevel,
  renderCompanionPersonaStaticSection,
  stabilizeAmbientForPrompt,
} from '../src/kv-cache-shield.ts'
import type { CompanionAmbientNow, CompanionLearningSignal, CompanionRecentPetMoment } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

const signal = () => new AbortController().signal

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
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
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

function systemPromptText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'system')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

function asOwner(ctx: Context) {
  const sig = signal()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'setSilent', args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: 'kv-shield-owner' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

function makeAmbient(overrides: Partial<CompanionAmbientNow> = {}): CompanionAmbientNow {
  return {
    simulated: true,
    activity: '上午专注阅读',
    location: '虚拟小屋',
    start: '09:00',
    end: '11:00',
    resting: 'awake',
    duePromises: [],
    timeline: [],
    summary: '上午专注阅读 · 虚拟小屋',
    ...overrides,
  }
}

describe('Companion KV-Cache Prefix Stability Shield', () => {
  it('produces byte-for-byte deterministic canonical JSON and expression output across independent calls and reordered inputs', () => {
    const objA = { z: 1, a: { d: -0, b: 'ok', c: undefined }, list: [{ y: 2, x: 1 }] }
    const objB = { list: [{ x: 1, y: 2 }], a: { b: 'ok', d: 0 }, z: 1 }
    expect(canonicalJsonStringify(objA)).toBe(canonicalJsonStringify(objB))
    expect(Buffer.from(canonicalJsonStringify(objA), 'utf8').equals(
      Buffer.from(canonicalJsonStringify(objB), 'utf8'),
    )).toBe(true)

    const snapshot = {
      silent: false,
      proactivity: 75,
      persona: { style: { playfulness: 65, proactivity: 75 } },
    }
    const ambientA = makeAmbient({
      start: '10:03',
      end: '10:19',
      duePromises: [
        { id: 'p-2', text: '晚上核对测试', targetDate: '2026-11-23' },
        { id: 'p-1', text: '下午看文档', targetDate: '2026-11-23' },
      ],
    })
    const ambientB = makeAmbient({
      start: '10:11',
      end: '10:28',
      duePromises: [
        { id: 'p-1', text: '下午看文档', targetDate: '2026-11-23' },
        { id: 'p-2', text: '晚上核对测试', targetDate: '2026-11-23' },
      ],
    })

    // Sub-30-minute clock churn aligns to the same 10:00..10:30 phase bucket
    expect(bucketClockMinutes('10:03', 30, 'floor')).toBe('10:00')
    expect(bucketClockMinutes('10:19', 30, 'ceil')).toBe('10:30')
    expect(stabilizeAmbientForPrompt(ambientA)).toEqual(stabilizeAmbientForPrompt(ambientB))

    const renderedA = renderExpressionContext(snapshot, {
      ambient: ambientA,
      customSchedule: true,
      desktopPulse: { category: 'coding', continuousMinutes: 16 },
      subjectiveInsights: ['偏好先给直觉再补推导', '喜欢短句交流'],
      compactStaticProse: true,
    })
    const renderedB = renderExpressionContext(snapshot, {
      ambient: ambientB,
      customSchedule: true,
      desktopPulse: { category: 'coding', continuousMinutes: 29 },
      subjectiveInsights: ['喜欢短句交流', '偏好先给直觉再补推导'],
      compactStaticProse: true,
    })

    expect(renderedA).toBe(renderedB)
    expect(Buffer.from(renderedA, 'utf8').equals(Buffer.from(renderedB, 'utf8'))).toBe(true)

    // Static persona section is strictly invariant and contains no dynamic persona name or 'vitals'
    const staticA = renderCompanionPersonaStaticSection()
    const staticB = renderCompanionPersonaStaticSection()
    expect(staticA).toBe(staticB)
    expect(staticA).toContain('<companion_persona_static>')
    expect(staticA).not.toContain('vitals')
    expect(COMPANION_PERSONA_STATIC_SECTION_NAME).toBe('avenlo-companion:persona-static')
    expect(COMPANION_PERSONA_STATIC_SECTION_ORDER).toBe(235)
  })

  it('returns byte-for-byte identical cached output across non-boundary minute ticks and suppresses ambient jitter inside the freeze window', () => {
    const cache = new CompanionContextCache({
      freezeWindowMs: DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
      maxSessions: 16,
    })
    const t0 = new Date(2026, 10, 23, 10, 2, 0).getTime()
    const snapshot = {
      silent: false,
      proactivity: 80,
      persona: { style: { playfulness: 60, proactivity: 80 } },
    }
    let renderCalls = 0
    const renderAt = (ambient: CompanionAmbientNow, pulseMinutes: number, now: number) => {
      const fingerprint = buildExpressionSemanticFingerprint({
        personaRevision: 1,
        moodRevision: 1,
        lifeRevision: 1,
        moodLevel: classifyMoodLevel({ label: '专注', current: { energy: 0.7, warmth: 0.5, calm: 0.6 } }),
        silent: snapshot.silent,
        playfulness: snapshot.persona.style.playfulness,
        proactivity: snapshot.proactivity,
        customSchedule: true,
        ambient,
        desktopPulse: { category: 'coding', continuousMinutes: pulseMinutes },
      })
      return cache.getOrRenderExpression('root-s1', fingerprint, now, () => {
        renderCalls += 1
        return renderExpressionContext(snapshot, {
          ambient,
          customSchedule: true,
          compactStaticProse: true,
          desktopPulse: { category: 'coding', continuousMinutes: pulseMinutes },
        })
      })
    }

    // Cold render at 10:02
    const first = renderAt(makeAmbient({ start: '10:02', end: '10:25', activity: '深度编程' }), 16, t0)
    expect(first.hit).toBe(false)
    expect(first.reason).toBe('cold')
    expect(renderCalls).toBe(1)

    // Default ambient freeze window is tuned to 8 minutes for crisp perception with strong KV-cache reuse
    expect(DEFAULT_AMBIENT_FREEZE_WINDOW_MS).toBe(8 * 60_000)

    // Advance 1m, 4m, 5m with sub-bucket clock & pulse churn -> exact cache hits, zero re-renders
    for (const [offsetMin, start, end, pulse] of [
      [1, '10:03', '10:26', 17],
      [4, '10:06', '10:28', 22],
      [5, '10:09', '10:29', 29],
    ] as const) {
      const step = renderAt(makeAmbient({ start, end, activity: '深度编程' }), pulse, t0 + offsetMin * 60_000)
      expect(step.hit).toBe(true)
      expect(step.suppressedJitter).toBe(false)
      expect(step.reason).toBe('cached')
      expect(step.text).toBe(first.text)
    }
    expect(renderCalls).toBe(1)
    expect(cache.hits).toBe(3)
    expect(cache.misses).toBe(1)
    expect(cache.suppressedJitterRefreshes).toBe(0)

    // At +6m (inside 8m freeze window), schedule slot and pulse bucket shift -> suppressed cleanly!
    const jittered = renderAt(
      makeAmbient({ start: '11:00', end: '12:00', activity: '午休小憩', resting: 'nap' }),
      35,
      t0 + 6 * 60_000,
    )
    expect(jittered.hit).toBe(true)
    expect(jittered.suppressedJitter).toBe(true)
    expect(jittered.reason).toBe('frozen-ambient')
    expect(jittered.text).toBe(first.text)
    expect(renderCalls).toBe(1)
    expect(cache.hits).toBe(4)
    expect(cache.misses).toBe(1)
    expect(cache.suppressedJitterRefreshes).toBe(1)
    expect(cache.hitRate).toBeCloseTo(4 / 5, 6)

    // At +8m (cooldown elapsed), the ambient shift commits cleanly
    const refreshed = renderAt(
      makeAmbient({ start: '11:00', end: '12:00', activity: '午休小憩', resting: 'nap' }),
      35,
      t0 + DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
    )
    expect(refreshed.hit).toBe(false)
    expect(refreshed.suppressedJitter).toBe(false)
    expect(refreshed.reason).toBe('ambient-refresh')
    expect(refreshed.text).not.toBe(first.text)
    expect(refreshed.text).toContain('午休小憩')
    expect(refreshed.text).toContain('"continuousMinutes":30')
    expect(renderCalls).toBe(2)
    expect(cache.misses).toBe(2)
  })

  it('invalidates immediately without cooldown delay on silent toggle, persona edit, explicit mood change, new pet interaction, and teaching-style change', () => {
    const cache = new CompanionContextCache({ freezeWindowMs: DEFAULT_AMBIENT_FREEZE_WINDOW_MS })
    const t0 = new Date(2026, 10, 23, 14, 0, 0).getTime()
    const baseAmbient = makeAmbient({ start: '14:00', end: '16:00', activity: '下午推进' })

    const runExpression = (
      now: number,
      params: {
        readonly personaRevision: number
        readonly moodRevision: number
        readonly moodLevel: string
        readonly silent: boolean
        readonly playfulness: number
        readonly proactivity: number
        readonly recentPetMoment?: CompanionRecentPetMoment
      },
    ) => {
      const fp = buildExpressionSemanticFingerprint({
        personaRevision: params.personaRevision,
        moodRevision: params.moodRevision,
        moodLevel: params.moodLevel,
        silent: params.silent,
        playfulness: params.playfulness,
        proactivity: params.proactivity,
        ambient: baseAmbient,
        ...(params.recentPetMoment === undefined ? {} : { recentPetMoment: params.recentPetMoment }),
      })
      return cache.getOrRenderExpression('urgent-session', fp, now, () => renderExpressionContext(
        {
          silent: params.silent,
          proactivity: params.proactivity,
          persona: { style: { playfulness: params.playfulness, proactivity: params.proactivity } },
        },
        {
          ambient: baseAmbient,
          compactStaticProse: true,
          ...(params.recentPetMoment === undefined ? {} : { recentPetMoment: params.recentPetMoment }),
        },
      ))
    }

    const base = {
      personaRevision: 1,
      moodRevision: 1,
      moodLevel: '平静|e:mid|w:low|c:mid',
      silent: false,
      playfulness: 70,
      proactivity: 70,
    }
    const r0 = runExpression(t0, base)
    expect(r0.reason).toBe('cold')

    // 1. Safety-critical silent toggle 1 second later -> immediate invalidation!
    const rSilent = runExpression(t0 + 1_000, { ...base, silent: true })
    expect(rSilent.hit).toBe(false)
    expect(rSilent.reason).toBe('urgent-change')
    expect(rSilent.text).toContain('"silent":true')
    expect(rSilent.text).toContain('全局静默免打扰已开启')

    // 2. Persona edit 2 seconds later -> immediate invalidation!
    const rPersona = runExpression(t0 + 2_000, {
      ...base,
      silent: false,
      personaRevision: 2,
      playfulness: 90,
      proactivity: 40,
    })
    expect(rPersona.hit).toBe(false)
    expect(rPersona.reason).toBe('urgent-change')
    expect(rPersona.text).toContain('"playfulness":90')
    expect(rPersona.text).toContain('"proactivity":40')

    // 3. Explicit mood change 3 seconds later -> immediate invalidation!
    const rMood = runExpression(t0 + 3_000, {
      ...base,
      silent: false,
      personaRevision: 2,
      playfulness: 90,
      proactivity: 40,
      moodRevision: 2,
      moodLevel: '开心|e:high|w:high|c:mid',
    })
    expect(rMood.hit).toBe(false)
    expect(rMood.reason).toBe('urgent-change')

    // 3b. Passive decay of bodyCueKey and decayed moodLabel respects the 8m ambient freeze window,
    //     while explicit mood update invalidates immediately via moodRevision + raw committed moodLevel!
    const decayBase = {
      personaRevision: 1,
      moodRevision: 1,
      moodLevel: '开心|e:high|w:high|c:mid',
      moodLabel: '开心',
      bodyCueKey: 'none',
      silent: false,
      playfulness: 70,
      proactivity: 70,
      ambient: baseAmbient,
    }
    const d0 = cache.getOrRenderExpression('passive-decay-session', buildExpressionSemanticFingerprint(decayBase), t0, () => 'decay-v0')
    expect(d0.reason).toBe('cold')
    const dFrozen = cache.getOrRenderExpression(
      'passive-decay-session',
      buildExpressionSemanticFingerprint({ ...decayBase, moodLabel: '平静', bodyCueKey: 'hungry|sleepy' }),
      t0 + 4 * 60_000,
      () => 'should-freeze',
    )
    expect(dFrozen.hit).toBe(true)
    expect(dFrozen.suppressedJitter).toBe(true)
    expect(dFrozen.reason).toBe('frozen-ambient')
    expect(dFrozen.text).toBe('decay-v0')

    const dRefreshed = cache.getOrRenderExpression(
      'passive-decay-session',
      buildExpressionSemanticFingerprint({ ...decayBase, moodLabel: '平静', bodyCueKey: 'hungry|sleepy' }),
      t0 + DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
      () => 'decay-refreshed',
    )
    expect(dRefreshed.hit).toBe(false)
    expect(dRefreshed.reason).toBe('ambient-refresh')
    expect(dRefreshed.text).toBe('decay-refreshed')

    const dExplicit = cache.getOrRenderExpression(
      'passive-decay-session',
      buildExpressionSemanticFingerprint({
        ...decayBase,
        moodRevision: 2,
        moodLevel: '振奋|e:high|w:mid|c:mid',
        moodLabel: '振奋',
      }),
      t0 + DEFAULT_AMBIENT_FREEZE_WINDOW_MS + 1_000,
      () => 'explicit-mood',
    )
    expect(dExplicit.hit).toBe(false)
    expect(dExplicit.reason).toBe('urgent-change')
    expect(dExplicit.text).toBe('explicit-mood')

    // 4. New pet interaction 4 seconds later -> immediate invalidation!
    const petMoment: CompanionRecentPetMoment = {
      kind: 'tail-slap',
      at: t0 + 4_000,
      expiresAt: t0 + 4_000 + 10 * 60_000,
      summary: '刚才连续被戳毛，一尾巴甩脸后正气呼呼背过身',
    }
    const rPet = runExpression(t0 + 4_000, {
      ...base,
      silent: false,
      personaRevision: 2,
      playfulness: 90,
      proactivity: 40,
      moodRevision: 3,
      moodLevel: '气鼓鼓甩尾|e:high|w:low|c:low',
      recentPetMoment: petMoment,
    })
    expect(rPet.hit).toBe(false)
    expect(rPet.reason).toBe('urgent-change')
    expect(rPet.text).toContain('"kind":"tail-slap"')

    // 5. Tutoring-affect: passive ageMinutes drift inside freeze window is suppressed,
    //    while teachingStyle change or new learning signal invalidates immediately!
    const trail: CompanionLearningSignal[] = [
      { kind: 'confused', topic: '动态规划', detail: '状态转移边界', at: t0, expiresAt: t0 + 20 * 60_000 },
    ]
    const tut0 = cache.getOrRenderTutoring(
      'urgent-session',
      buildTutoringSemanticFingerprint({ teachingStyle: 'balanced', learningTrailRevision: 1, learningTrail: trail, now: t0 }),
      t0,
      () => renderTutoringAffectDynamicContext(trail, 'balanced', t0),
    )
    expect(tut0.reason).toBe('cold')
    expect(tut0.text).toContain('"ageMinutes":0')

    // At +6m, ageMinutes bucket ticks 0 -> 5 inside 10m freeze window -> suppressed!
    const tutJitter = cache.getOrRenderTutoring(
      'urgent-session',
      buildTutoringSemanticFingerprint({
        teachingStyle: 'balanced',
        learningTrailRevision: 1,
        learningTrail: trail,
        now: t0 + 6 * 60_000,
      }),
      t0 + 6 * 60_000,
      () => renderTutoringAffectDynamicContext(trail, 'balanced', t0 + 6 * 60_000),
    )
    expect(tutJitter.hit).toBe(true)
    expect(tutJitter.suppressedJitter).toBe(true)
    expect(tutJitter.text).toBe(tut0.text)

    // Teaching-style change at +6m 5s -> immediate invalidation!
    const tutStyle = cache.getOrRenderTutoring(
      'urgent-session',
      buildTutoringSemanticFingerprint({
        teachingStyle: 'hands-on-lab',
        learningTrailRevision: 1,
        learningTrail: trail,
        now: t0 + 6 * 60_000 + 5_000,
      }),
      t0 + 6 * 60_000 + 5_000,
      () => renderTutoringAffectDynamicContext(trail, 'hands-on-lab', t0 + 6 * 60_000 + 5_000),
    )
    expect(tutStyle.hit).toBe(false)
    expect(tutStyle.reason).toBe('urgent-change')
    expect(tutStyle.text).toContain('实验台动手优先')
  })

  it('enforces bounded LRU session capacity, explicit session eviction, and accurate telemetry with zero memory leak', () => {
    const cache = new CompanionContextCache({ maxSessions: 4 })
    const now = new Date(2026, 10, 23, 12, 0, 0).getTime()
    const fp = buildExpressionSemanticFingerprint({
      silent: false,
      playfulness: 50,
      proactivity: 50,
    })

    for (let i = 0; i < 4; i += 1) {
      cache.getOrRenderExpression(`s-${String(i)}`, fp, now, () => `payload-${String(i)}`)
    }
    expect(cache.size).toBe(4)

    // Touch s-0 so s-1 becomes least-recently-used
    const touched = cache.getOrRenderExpression('s-0', fp, now + 1_000, () => 'should-not-run')
    expect(touched.hit).toBe(true)
    expect(touched.text).toBe('payload-0')

    // Insert s-4 -> evicts s-1 while keeping s-0, s-2, s-3, s-4
    cache.getOrRenderExpression('s-4', fp, now + 2_000, () => 'payload-4')
    expect(cache.size).toBe(4)
    expect(cache.hasSession('s-1')).toBe(false)
    expect(cache.hasSession('s-0')).toBe(true)
    expect(cache.hasSession('s-4')).toBe(true)

    // Stress churn across 200 distinct sessions -> strictly bounded to maxSessions === 4
    for (let i = 5; i < 205; i += 1) {
      cache.getOrRenderExpression(`s-${String(i)}`, fp, now + i * 1_000, () => `payload-${String(i)}`)
    }
    expect(cache.size).toBe(4)
    expect(cache.telemetry().cachedSessions).toBe(4)

    // Explicit eviction and clear
    expect(cache.evictSession('s-204')).toBe(true)
    expect(cache.evictSession('s-204')).toBe(false)
    expect(cache.size).toBe(3)
    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.telemetry().cachedSessions).toBe(0)
  })

  it('protects live multi-turn root session KV-cache prefixes across schedule boundary churn and invalidates immediately on urgent mutations', async () => {
    const dir = await makeTempDir('avenlo-companion-kv-shield-')
    vi.stubEnv('DSH_HOME', dir)

    let currentNow = new Date(2026, 10, 23, 10, 56, 0).getTime()
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow)

    let pulseMinutes = 16
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(question => ({ id: question.id, selected: ['应用'] })),
    }))
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloDesktopPulse', {
      current: () => ({
        enabled: true,
        paused: false,
        category: 'coding',
        continuousMinutes: pulseMinutes,
      }),
    }])

    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)

    const sig = signal()
    const owner = asOwner(ctx)
    const expectedPlan = await owner.readDayPlan('2026-11-23', sig)
    await owner.applyLife({
      kind: 'dayplan',
      date: '2026-11-23',
      title: '缓存稳定性日程',
      mood: '专注',
      items: [
        { start: '10:00', end: '11:00', activity: '上午专注编码', location: '虚拟书桌', detail: '实现缓存护盾', with: '独自' },
        { start: '11:00', end: '12:00', activity: '午间整理总结', location: '虚拟书架', detail: '复盘结果', with: '独自' },
      ],
      expected: expectedPlan,
    }, sig)

    const rootId = SessionId('kv-shield-root')
    const rootHandle = await ctx.agents.create({
      sessionId: rootId,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'chat' },
    })
    const rootAgent = rootHandle.agent
    let rootDisposed = false
    cleanups.push(async () => {
      if (!rootDisposed) await rootHandle.dispose()
    })
    const subHandle = await ctx.agents.create({
      sessionId: SessionId('kv-shield-sub'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: rootAgent.session.id },
    })
    cleanups.push(() => subHandle.dispose())

    await ctx.avenloCompanion.setVibePreset('chatty-clingy', sig)

    // Advance 1s past boot so initial mood.reason settles before Turn 1 (matching real post-startup turns)
    currentNow += 1_000

    // Turn 1 at 10:56:01 (inside '上午专注编码' 10:00-11:00)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '第一轮问题' }], source: { kind: 'user', rpcId: 'k1' } }))
    await rootAgent.whenIdle()
    const req1 = adapter.requests[0]!
    expect(systemPromptText(req1)).toContain('<companion_persona_static>')
    expect(systemPromptText(req1)).not.toContain('vitals')
    const ctx1 = runtimeContextText(req1)
    expect(ctx1).toContain('<companion_expression>')
    expect(ctx1).toContain('上午专注编码')
    const runtimeEventsAfterTurn1 = rootAgent.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === 'runtime-context',
    ).length

    // Subagent must NOT receive <companion_persona_static> or <companion_expression>
    subHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '子代理检查' }], source: { kind: 'user', rpcId: 'ks1' } }))
    await subHandle.agent.whenIdle()
    const subReq = adapter.requests[1]!
    expect(systemPromptText(subReq)).not.toContain('<companion_persona_static>')
    expect(runtimeContextText(subReq)).not.toContain('<companion_expression>')

    // Turn 2 at 11:02 (+6m: crosses 11:00 schedule boundary AND pulse bucket 15 -> 30, still within 10m freeze window!)
    currentNow = new Date(2026, 10, 23, 11, 2, 0).getTime()
    pulseMinutes = 35
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '第二轮跨时段问题' }], source: { kind: 'user', rpcId: 'k2' } }))
    await rootAgent.whenIdle()
    const req2 = adapter.requests[2]!
    expect(runtimeContextText(req2)).toBe(ctx1)
    const runtimeEventsAfterTurn2 = rootAgent.session.snapshotEvents().filter(
      event => event.type === 'user/message' && event.data.source.kind === 'runtime-context',
    ).length
    expect(runtimeEventsAfterTurn2).toBe(runtimeEventsAfterTurn1)
    const telemetryAfterFreeze = ctx.avenloCompanion.contextCacheTelemetry()
    expect(telemetryAfterFreeze.hits).toBeGreaterThan(0)
    expect(telemetryAfterFreeze.suppressedJitterRefreshes).toBeGreaterThan(0)

    // Turn 3 at 11:03: safety-critical silent toggle invalidates immediately!
    currentNow = new Date(2026, 10, 23, 11, 3, 0).getTime()
    await owner.setSilent(true, sig)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '静默测试' }], source: { kind: 'user', rpcId: 'k3' } }))
    await rootAgent.whenIdle()
    const ctx3 = runtimeContextText(adapter.requests[3]!)
    expect(ctx3).toContain('"silent":true')

    // Turn 4 at 11:03:10: teaching-style change invalidates tutoring-affect immediately!
    currentNow += 10_000
    await owner.setTeachingStyle('concise-direct', sig)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '换教学风格' }], source: { kind: 'user', rpcId: 'k4' } }))
    await rootAgent.whenIdle()
    const ctx4 = runtimeContextText(adapter.requests[4]!)
    expect(ctx4).toContain('<companion_tutoring_affect>')
    expect(ctx4).toContain('极简直给结论')

    // Turn 5 at 11:03:20: persona edit via tool invalidates immediately!
    currentNow += 10_000
    await owner.setSilent(false, sig)
    const profileRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_profile_set',
      callId: ToolCallId('kv-edit-persona'),
      arguments: { playfulness: 25, proactivity: 65 },
      agent: rootAgent,
      signal: sig,
    })
    expect(profileRes.isError).toBe(false)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '改人设后' }], source: { kind: 'user', rpcId: 'k5' } }))
    await rootAgent.whenIdle()
    const ctx5 = runtimeContextText(adapter.requests[5]!)
    expect(ctx5).toContain('"playfulness":25')
    expect(ctx5).toContain('"proactivity":65')

    // Turn 6 at 11:03:30: explicit mood update invalidates immediately!
    currentNow += 10_000
    const missesBeforeMood = ctx.avenloCompanion.contextCacheTelemetry().misses
    const moodRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_mood',
      callId: ToolCallId('kv-edit-mood'),
      arguments: { label: '振奋', energy_delta: 0.25, reason: '显式心情变更即时失效验证' },
      agent: rootAgent,
      signal: sig,
    })
    expect(moodRes.isError).toBe(false)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '改心情后' }], source: { kind: 'user', rpcId: 'k6' } }))
    await rootAgent.whenIdle()
    expect(ctx.avenloCompanion.contextCacheTelemetry().misses).toBeGreaterThan(missesBeforeMood)

    // Turn 7 at 11:03:40: new pet interaction invalidates immediately!
    currentNow += 10_000
    expect(await ctx.avenloCompanion.recordPetInteraction(rootId, 'tail-slap', sig)).toBe(true)
    rootAgent.followup(createUserMessage({ content: [{ type: 'text', text: '桌宠互动后' }], source: { kind: 'user', rpcId: 'k7' } }))
    await rootAgent.whenIdle()
    const ctx7 = runtimeContextText(adapter.requests[7]!)
    expect(ctx7).toContain('"kind":"tail-slap"')

    // Disposing the root agent cleanly evicts its cached session
    expect(ctx.avenloCompanion.contextCacheTelemetry().cachedSessions).toBe(1)
    rootDisposed = true
    await rootHandle.dispose()
    await vi.waitFor(() => {
      expect(ctx.avenloCompanion.contextCacheTelemetry().cachedSessions).toBe(0)
    })
  })

  it('trims dynamic companion prompt tax on pure engineering turns under super-agent while preserving explicit companion chat and silent safety guard', async () => {
    // 1. Unit classification checks: pure engineering vs explicit companion/emotional turns
    expect(isPureEngineeringTurnText('帮我排查 src/auth.ts 的 TypeError 报错并跑 pnpm run typecheck')).toBe(true)
    expect(isPureEngineeringTurnText('请重构这个函数：\n```ts\nexport const add = (a: number, b: number) => a + b\n```')).toBe(true)
    expect(isPureEngineeringTurnText('git status 看下哪里改了')).toBe(true)
    expect(isPureEngineeringTurnText('早安呀，今天好累陪我聊两句')).toBe(false)
    expect(isPureEngineeringTurnText('大肥鱼帮我看看 src/auth.ts 顺便记下今天心情')).toBe(false)
    expect(isPureEngineeringTurnText('帮我记一下今天状态')).toBe(false)

    // 2. renderExpressionContext lean mode strips fluff when silent=false & keeps safety constraint when silent=true
    const richSnap = {
      silent: false,
      proactivity: 85,
      persona: { style: { playfulness: 80, proactivity: 85 } },
    }
    expect(renderExpressionContext(richSnap, {
      ambient: makeAmbient(),
      customSchedule: true,
      desktopPulse: { category: 'coding', continuousMinutes: 30 },
      subjectiveInsights: ['偏好先给结论'],
      engineeringLeanMode: true,
    })).toBe('')

    const silentLean = renderExpressionContext({ ...richSnap, silent: true }, {
      ambient: makeAmbient(),
      customSchedule: true,
      desktopPulse: { category: 'coding', continuousMinutes: 30 },
      engineeringLeanMode: true,
    })
    expect(silentLean).toContain('"silent":true')
    expect(silentLean).toContain('全局静默免打扰已开启')
    expect(silentLean).not.toContain('上午专注阅读')
    expect(silentLean).not.toContain('desktopPulse')

    // 3. Live super-agent root: pure engineering turn drops <companion_expression>; explicit companion turn restores it immediately
    const dir = await makeTempDir('avenlo-super-lean-')
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)

    const sig = signal()
    await ctx.avenloCompanion.setVibePreset('chatty-clingy', sig)
    const superHandle = await ctx.agents.create({
      sessionId: SessionId('super-lean-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'super-agent' },
    })
    cleanups.push(() => superHandle.dispose())

    // Turn 1: pure engineering prompt -> <companion_expression> silenced (0 dynamic companion prompt tax)
    superHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我排查 src/auth.ts 的 TypeError 报错并运行 pnpm run lint' }],
      source: { kind: 'user', rpcId: 'eng-1' },
    }))
    await superHandle.agent.whenIdle()
    expect(runtimeContextText(adapter.requests[0]!)).not.toContain('<companion_expression>')

    // Turn 2: explicit companion chat -> <companion_expression> restored immediately
    superHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '辛苦啦大肥鱼，今天好累陪我聊两句' }],
      source: { kind: 'user', rpcId: 'chat-2' },
    }))
    await superHandle.agent.whenIdle()
    expect(runtimeContextText(adapter.requests[1]!)).toContain('<companion_expression>')
  })
})
