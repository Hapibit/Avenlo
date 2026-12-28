import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import * as companion from '../src/index.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { builtinBodyState, initialBodyState, projectBodyState } from '../src/body-state.ts'
import { renderExpressionContext } from '../src/context.ts'
import {
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  buildExpressionSemanticFingerprint,
  renderCompanionPersonaStaticSection,
  summarizeBodyCue,
} from '../src/kv-cache-shield.ts'
import type { ExpressionFingerprintInput } from '../src/kv-cache-shield.ts'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { defaultLifeSettings, defaultSchedule } from '../src/life.ts'
import type { DiaryEntry, LifeOverview, PromiseItem } from '../src/life.ts'
import { createMood, styleOf } from '../src/model.ts'
import { selectActiveSubjectiveInsights } from '../src/persona-tree.ts'
import { computeRelationshipSummary } from '../src/relationship.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { defaultPersona } from '../src/store-persistence.ts'
import type { GrowthId, GrowthTrait } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function makeTempDir(prefix = 'avenlo-persona-coherence-'): Promise<string> {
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

function makeLifeFixture(overrides: Partial<LifeOverview> = {}): LifeOverview {
  return {
    settings: defaultLifeSettings(),
    diary: [],
    reviews: [],
    promises: [],
    schedule: defaultSchedule(),
    today: null,
    tomorrow: null,
    history: [],
    ...overrides,
  }
}

function makeTrait(id: string, text: string, overrides: Partial<GrowthTrait> = {}): GrowthTrait {
  return {
    id: id as GrowthId,
    text,
    source: 'test-session',
    weight: 1,
    pinned: false,
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    stream: 'subjective_insight',
    layer: 'trait',
    ...overrides,
  }
}

describe('M4: Companion Persona Expression, Relationship Coherence & Anti-Slop', () => {
  it('enforces default-empty invariants for styleOf({}), defaultPersona() + neutral mood, minimal snapshots, and calm follicular body', async () => {
    const now = new Date(2026, 10, 23, 10, 30, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const dir = await makeTempDir()
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const body = store.bodyOverview('2026-11', '2026-11-23', now)

    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: styleOf({}) },
    })).toBe('')

    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { playfulness: 50, proactivity: 50 } },
    })).toBe('')

    expect(renderExpressionContext({
      silent: false,
      proactivity: 50,
      persona: { style: { playfulness: 15, proactivity: 50 } },
    })).toBe('')

    const built = defaultPersona(3)
    expect(renderExpressionContext({
      silent: false,
      proactivity: built.style.proactivity,
      mood: createMood(now),
      persona: { style: built.style },
    })).toBe('')

    expect(summarizeBodyCue(body)).toBeUndefined()
    expect(renderExpressionContext(store.snapshot(undefined, now), { body })).toBe('')

    store.dispose()
  })

  it('translates non-default style, mood, body, and relationship into concrete anti-sycophancy styleCues and invalidates fingerprint immediately', () => {
    const baseSnapshot = {
      silent: false,
      proactivity: 50,
      mood: createMood(1_000),
      persona: {
        style: {
          playfulness: 50,
          proactivity: 50,
          length: 'normal' as const,
          cute: 0,
          action: 0,
          custom: '',
        },
      },
    }

    // Non-default style traits individually trigger styleCues without duplicating static anti-sycophancy prose
    const longCtx = renderExpressionContext({
      ...baseSnapshot,
      persona: { style: { ...baseSnapshot.persona.style, length: 'long' } },
    })
    expect(longCtx).toContain('styleCues')
    expect(longCtx).toContain('篇幅偏详尽')
    expect(longCtx).not.toContain('表达底线')

    const cuteCtx = renderExpressionContext({
      ...baseSnapshot,
      persona: { style: { ...baseSnapshot.persona.style, cute: 2 } },
    })
    expect(cuteCtx).toContain('高亲切可爱感')

    const actionCtx = renderExpressionContext({
      ...baseSnapshot,
      persona: { style: { ...baseSnapshot.persona.style, action: 2 } },
    })
    expect(actionCtx).toContain('明显动作神态')

    const customCtx = renderExpressionContext({
      ...baseSnapshot,
      persona: { style: { ...baseSnapshot.persona.style, custom: '说话直接干脆，别绕弯子' } },
    })
    expect(customCtx).toContain('偏好口吻：说话直接干脆，别绕弯子')

    const moodCtx = renderExpressionContext({
      ...baseSnapshot,
      mood: { label: '振奋', current: { energy: 0.85, warmth: 0.72, calm: 0.48 } },
    })
    expect(moodCtx).toContain('此刻心境（振奋')

    const bodyCtx = renderExpressionContext(baseSnapshot, {
      body: {
        phase: 'pms',
        symptoms: ['敏感', '疲劳'],
        derived: [{ key: 'energy', value: 28 }, { key: 'irritability', value: 65 }],
      },
    })
    expect(bodyCtx).toContain('经前敏感期')
    expect(bodyCtx).toContain('精力偏低')
    expect(bodyCtx).toContain('易怒阈值偏高')

    // Fingerprint urgentKey invalidates immediately inside freeze window for every styleCues input
    const cache = new CompanionContextCache({ freezeWindowMs: DEFAULT_AMBIENT_FREEZE_WINDOW_MS })
    const t0 = new Date(2026, 10, 23, 14, 0, 0).getTime()
    const baseFpInput: ExpressionFingerprintInput = {
      personaRevision: 1,
      moodRevision: 1,
      moodLevel: '平静|e:mid|w:low|c:mid',
      moodLabel: '平静',
      silent: false,
      playfulness: 50,
      proactivity: 50,
      styleLength: 'short',
      cute: 1,
      action: 0,
      customStyle: '默认口吻',
      bodyCueKey: 'none',
    }
    const r0 = cache.getOrRenderExpression('fp-s1', buildExpressionSemanticFingerprint(baseFpInput), t0, () => 'v0')
    expect(r0.reason).toBe('cold')

    const mutations: readonly [string, Partial<ExpressionFingerprintInput>][] = [
      ['length', { styleLength: 'long' }],
      ['cute', { cute: 2 }],
      ['action', { action: 1 }],
      ['customStyle', { customStyle: '改用简洁工程口吻' }],
      ['explicitMood', { moodRevision: 2, moodLevel: '开心|e:high|w:high|c:mid', moodLabel: '开心' }],
    ]
    mutations.forEach(([label, patch], index) => {
      const res = cache.getOrRenderExpression(
        'fp-s1',
        buildExpressionSemanticFingerprint({ ...baseFpInput, ...patch }),
        t0 + (index + 1) * 1_000,
        () => `v-${label}`,
      )
      expect(res.hit).toBe(false)
      expect(res.reason).toBe('urgent-change')
      expect(res.text).toBe(`v-${label}`)
    })

    // Passive decay of moodLabel & bodyCueKey respects ambient freeze window and refreshes after cooldown
    const p0 = cache.getOrRenderExpression('fp-passive', buildExpressionSemanticFingerprint(baseFpInput), t0, () => 'p0')
    expect(p0.reason).toBe('cold')
    const pFrozen = cache.getOrRenderExpression(
      'fp-passive',
      buildExpressionSemanticFingerprint({ ...baseFpInput, moodLabel: '疲惫', bodyCueKey: 'pms|low-energy' }),
      t0 + 60_000,
      () => 'p-frozen',
    )
    expect(pFrozen.hit).toBe(true)
    expect(pFrozen.reason).toBe('frozen-ambient')
    const pRefreshed = cache.getOrRenderExpression(
      'fp-passive',
      buildExpressionSemanticFingerprint({ ...baseFpInput, moodLabel: '疲惫', bodyCueKey: 'pms|low-energy' }),
      t0 + DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
      () => 'p-refreshed',
    )
    expect(pRefreshed.hit).toBe(false)
    expect(pRefreshed.reason).toBe('ambient-refresh')
    expect(pRefreshed.text).toBe('p-refreshed')

    // Static persona section stays anti-sycophancy and strictly free of 'vitals'
    const staticSection = renderCompanionPersonaStaticSection()
    expect(staticSection).toContain('反谄媚')
    expect(staticSection).not.toContain('vitals')
  })

  it('keeps sharedMemoryCount parity between UI RPC and expression prompt while preserving 老搭子 and anti-sycophancy toneHints', async () => {
    // 1. Relationship toneHint checks across stages
    const dayZero = new Date(2026, 9, 1, 9, 0, 0).getTime()
    const tacitState = initialBodyState(dayZero)
    tacitState.config = { ...tacitState.config, intimacy: 330, firstMetAt: dayZero, petCount: 8, sootheCount: 4, treatCount: 4 }
    const tacitNow = new Date(2026, 9, 23, 12, 0, 0).getTime()
    const makeDiary = (i: number): DiaryEntry => ({
      id: `d-${i}`,
      date: `2026-10-${String(i + 2).padStart(2, '0')}`,
      text: `日常 ${i}`,
      moodLabel: '平静',
      source: 'owner-ui',
      createdAt: dayZero + (i + 1) * 86_400_000,
    })
    const makePromise = (i: number): PromiseItem => ({
      id: `p-${i}`,
      text: `约定 ${i}`,
      dueAt: 0,
      status: 'done',
      source: 'owner-ui',
      conversation: '',
      createdAt: dayZero,
      doneAt: tacitNow,
      remindedAt: 0,
    })
    const tacitSummary = computeRelationshipSummary({
      body: projectBodyState(tacitState, '2026-10', '2026-10-23', { hunger: 0.35, thirst: 0.25, sleepiness: 0.2 }, tacitNow),
      life: makeLifeFixture({
        diary: Array.from({ length: 8 }, (_, i) => makeDiary(i)),
        promises: [makePromise(1), makePromise(2), makePromise(3)],
      }),
      now: tacitNow,
      desktopChatTurns: 10,
    })
    expect(tacitSummary.stageId).toBe('tacit')
    expect(tacitSummary.toneHint).toContain('老搭子')
    expect(tacitSummary.toneHint).toMatch(/不顺着|直说|真话/u)

    const baseAcq = computeRelationshipSummary({
      body: projectBodyState(builtinBodyState(dayZero), '2026-10', '2026-10-01', { hunger: 0.35, thirst: 0.25, sleepiness: 0.2 }, dayZero),
      life: makeLifeFixture(),
      now: dayZero,
    })
    expect(baseAcq.stageId).toBe('acquaintance')
    expect(baseAcq.toneHint).toMatch(/大白话|不.*讨好/u)

    // 2. Live prompt vs UI RPC parity for sharedMemoryCount
    const dir = await makeTempDir('avenlo-rel-parity-')
    vi.stubEnv('DSH_HOME', dir)
    const now = new Date(2026, 10, 23, 14, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    // intimacy = 200 (12.5) + 10 SQLite memories (>7d old, +8 + 1.5 active day) -> crosses 20 -> '渐生默契'
    const preStore = await CompanionStore.open(join(dir, 'avenlo', 'avenlo-core.sqlite'))
    await preStore.updateBody({ intimacy: 200 }, new AbortController().signal)
    const oldIso = new Date(now - 20 * 86_400_000).toISOString()
    preStore.coreDb().withImmediateTx((_db, prepare) => {
      const ins = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      for (let idx = 0; idx < 10; idx += 1) {
        ins.run(`m-${idx}`, `共同协作记忆 ${idx}`, idx + 1, oldIso, JSON.stringify({ id: `m-${idx}`, createdAt: oldIso }))
      }
    })
    preStore.dispose()

    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)

    const agent = await createChatRootAgent(ctx, SessionId('rel-parity-root'), { provider: 'mock', model: 'mock' })
    const uiSummary = ctx.avenloCompanion.relationshipSummary(now)
    expect(uiSummary.stageId).toBe('warming')
    expect(uiSummary.stageLabel).toBe('渐生默契')

    const heroSig = new AbortController().signal
    const heroInvocation: RemoteInvocation = {
      request: { namespace: 'avenloCompanion', method: 'getLifeHeroSnapshot', args: {} },
      service: 'avenloCompanionUi',
      peer: {
        id: 'rel-parity-owner' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: heroSig,
        dispose: async () => {},
      },
      signal: heroSig,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    const heroCtx = ctx.extend({ invocation: heroInvocation })
    const heroSnapshot = await heroCtx.avenloCompanionUi.getLifeHeroSnapshot(agent.session.id, heroSig)
    expect(heroSnapshot.relationship.stageLabel).toBe(uiSummary.stageLabel)
    expect(heroSnapshot.relationship.score).toBe(uiSummary.score)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: '检查关系阶段同步' }], source: { kind: 'user', rpcId: 'rp-1' } }))
    await agent.whenIdle()
    const runtimeText = runtimeContextText(adapter.requests[0]!)
    expect(runtimeText).toContain('<companion_expression>')
    expect(runtimeText).toContain(`"stageLabel":"${uiSummary.stageLabel}"`)
    expect(runtimeText).toContain(uiSummary.toneHint)
  })

  it('deduplicates near-identical subjective insights deterministically while preserving distinct high-priority insights', async () => {
    const items: GrowthTrait[] = [
      makeTrait('g-pinned', '喜欢先用大白话直觉讲清原理，再补公式推导', { pinned: true, weight: 2, updatedAt: 100 }),
      makeTrait('g-dup-punct', '喜欢先用大白话直觉讲清原理再补公式推导！', { weight: 10, updatedAt: 500 }),
      makeTrait('g-dup-near', '偏爱先用大白话直觉讲清楚原理，再补公式推导', { weight: 5, updatedAt: 400 }),
      makeTrait('g-demoted', '已失效的旧习惯不应出现在投影中', { weight: 9, updatedAt: 600, evidenceStatus: 'demoted' }),
      makeTrait('g-trait-only', '普通特质不属于主观洞察流', { stream: 'trait', weight: 9, updatedAt: 700 }),
      makeTrait('g-distinct-1', '写代码遇到复杂状态机时喜欢先画草图验证边界', { weight: 3, updatedAt: 300 }),
      makeTrait('g-distinct-2', '深夜排查问题时偏好直接给最小复现命令与日志位置', { weight: 2, updatedAt: 200 }),
    ]

    const selected = selectActiveSubjectiveInsights(items, 3)
    expect(selected).toEqual([
      '喜欢先用大白话直觉讲清原理，再补公式推导',
      '写代码遇到复杂状态机时喜欢先画草图验证边界',
      '深夜排查问题时偏好直接给最小复现命令与日志位置',
    ])

    // Verify CompanionStore.activeSubjectiveInsights delegates identically
    const dir = await makeTempDir('avenlo-insight-dedup-')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    await store.addGrowth({
      text: '喜欢先用大白话直觉讲清原理，再补公式推导',
      source: 's1',
      stream: 'subjective_insight',
      pinned: true,
      weight: 2,
    })
    await store.addGrowth({
      text: '偏爱先用大白话直觉讲清楚原理，再补公式推导',
      source: 's1',
      stream: 'subjective_insight',
      weight: 4,
    })
    await store.addGrowth({
      text: '周末调试性能热点时喜欢看前后对比数据表',
      source: 's1',
      stream: 'subjective_insight',
      weight: 2,
    })

    const storeInsights = store.activeSubjectiveInsights(3)
    expect(storeInsights).toEqual([
      '喜欢先用大白话直觉讲清原理，再补公式推导',
      '周末调试性能热点时喜欢看前后对比数据表',
    ])
    store.dispose()
  })
})
