import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ReasoningEffortId, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { LEGACY_PET_ID } from '../src/collection.ts'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import { EphemeralChatFlightCoordinator } from '../src/ephemeral-chat-flight.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { PetId } from '../src/types.ts'
import {
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  derivePetBackgroundSessionId,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  generateFallbackEphemeralChat,
  pickLowReasoningEffort,
  readCompanionAmbient,
  readCompanionLearningSignal,
  readCompanionPersonaContext,
  readCompanionTeachingStyle,
  readMemoryDigestSummary,
  recordOptionalEphemeralMemoryCue,
  runPetLlmFallbackStream,
  sanitizeModelFailureReason,
} from '../src/ephemeral-chat.ts'

describe('ephemeral-chat temporal grounding and error sanitization', () => {
  it('formats local clock, period, and elapsed gap while guarding negative clock jumps', () => {
    const base = new Date('2026-11-26T21:15:00+08:00').getTime()
    const fresh = formatTemporalGroundingLine(base)
    expect(fresh).toContain('21:15')
    expect(fresh).toContain('晚上')
    expect(fresh).toContain('本次对话刚开始')

    const tenMinLater = formatTemporalGroundingLine(base, base - 10 * 60_000)
    expect(tenMinLater).toContain('约 10 分钟前')

    const negativeDelta = formatTemporalGroundingLine(base, base + 30_000)
    expect(negativeDelta).toContain('刚刚')
  })

  it('splits static KV-cacheable system prompt from volatile transient user context across minutes', () => {
    const t1 = new Date('2026-11-26T15:30:00+08:00').getTime()
    const t2 = new Date('2026-11-26T15:47:00+08:00').getTime()
    const sys1 = buildEphemeralChatSystemPrompt({
      petName: '大肥鱼',
      nowMs: t1,
      lastTurnAt: t1 - 5 * 60_000,
      moodLabel: '心情暖洋洋',
      recentTactile: '刚刚被温柔摸了摸头',
      recentLearning: '用户刚在交互实验台点了没看懂',
      ambientSummary: '下午推进中',
      duePromises: ['今晚十一点前睡觉'],
      digest: '最近在练滑动窗口',
      upcomingTodos: ['整理桌面'],
    })
    const sys2 = buildEphemeralChatSystemPrompt({
      petName: '大肥鱼',
      nowMs: t2,
      moodLabel: '困困的',
      upcomingTodos: ['买牛奶'],
    })
    // System prompt stays 100% byte-identical across minutes and volatile state changes
    expect(sys1).toBe(sys2)
    expect(sys1).toContain('一切以用户为准')
    expect(sys1).toContain('严禁输出括号动作或神态描写')
    expect(sys1).not.toContain('15:30')
    expect(sys1).not.toContain('约 5 分钟前')
    expect(sys1).not.toContain('心情暖洋洋')
    expect(sys1).not.toContain('刚刚被温柔摸了摸头')
    expect(sys1).not.toContain('下午推进中')
    expect(sys1).not.toContain('今晚十一点前睡觉')
    expect(sys1).not.toContain('最近在练滑动窗口')
    expect(sys1).not.toContain('整理桌面')

    const userCtx = buildEphemeralChatUserContext({
      nowMs: t1,
      lastTurnAt: t1 - 5 * 60_000,
      moodLabel: '心情暖洋洋',
      recentTactile: '刚刚被温柔摸了摸头',
      recentLearning: '用户刚在交互实验台点了没看懂',
      ambientSummary: '下午推进中',
      duePromises: ['今晚十一点前睡觉'],
      digest: '最近在练滑动窗口',
      upcomingTodos: ['整理桌面'],
    })
    expect(userCtx).toContain('15:30')
    expect(userCtx).toContain('约 5 分钟前')
    expect(userCtx).toContain('心情暖洋洋')
    expect(userCtx).toContain('刚刚被温柔摸了摸头')
    expect(userCtx).toContain('学习探索现场:用户刚在交互实验台点了没看懂')
    expect(userCtx).toContain('搭子自身模拟日常（仅虚拟小屋背景，非用户日程）:下午推进中')
    expect(userCtx).toContain('近期到期承诺/约定:今晚十一点前睡觉')
    expect(userCtx).toContain('用户近期真实记忆线索:最近在练滑动窗口')
    expect(userCtx).toContain('用户个人待办:整理桌面')

    const customPrompt = buildEphemeralChatSystemPrompt({
      petName: '小橘',
    })
    expect(customPrompt).toContain('「小橘」')
    expect(customPrompt).not.toContain('「大肥鱼」')
  })

  it('sanitizes credentials/tokens while surfacing quota and network causes cleanly', () => {
    expect(sanitizeModelFailureReason('Authorization: Bearer sk-secret123456')).toBe('模型凭据或鉴权异常，请检查当前模型设置～')
    expect(sanitizeModelFailureReason('HTTP 429 rate_limit exceeded')).toBe('模型额度不足或触发限流，请稍后再试或切换模型～')
    expect(sanitizeModelFailureReason('ECONNRESET fetch failed')).toBe('连接模型服务超时或网络异常，请稍后再试～')
  })

  it('extracts actual persona description, style traits, posture, vitals, learning signal, and numeric digest timestamp', async () => {
    const ctx = new Context()
    try {
      const getPetDigest = vi.fn(() => [{ summary: '最近在练滑动窗口' }])
      const learningSignalFor = vi.fn(() => ({
        kind: 'confused',
        topic: '滑动窗口右指针',
        title: '双指针实验台',
        detail: 'left=1, right=4',
        at: 1_000,
        expiresAt: 100_000,
      }))
      ctx.reflect.provide('avenloMemoryDigest', { getPetDigest })
      ctx.reflect.provide('avenloCompanion', {
        snapshotFor: () => ({
          persona: {
            name: '阿橘',
            description: '住在书桌旁的毒舌猫系代码搭子',
            style: { playfulness: 82, cute: 2, selfMock: true, swearLevel: 'light', custom: '短句吐槽风' },
          },
          posture: { label: '耐心陪伴' },
          mood: { label: '元气满满' },
          vitals: { label: '精神不错' },
        }),
        learningSignalFor,
      })

      const personaText = readCompanionPersonaContext(ctx, 's-1')
      expect(personaText).toContain('搭子名:阿橘')
      expect(personaText).toContain('住在书桌旁的毒舌猫系代码搭子')
      expect(personaText).toContain('很俏皮爱打趣')
      expect(personaText).toContain('短句吐槽风')
      expect(personaText).toContain('当前姿态:耐心陪伴')
      expect(personaText).toContain('此刻心情:元气满满')
      expect(personaText).toContain('身体状态:精神不错')

      const learningText = readCompanionLearningSignal(ctx, 's-1', 5_000)
      expect(learningText).toContain('双指针实验台')
      expect(learningText).toContain('left=1, right=4')
      expect(learningSignalFor).toHaveBeenCalledWith('s-1', 5_000)

      expect(readMemoryDigestSummary(ctx, 123_456)).toBe('最近在练滑动窗口')
      expect(getPetDigest).toHaveBeenCalledWith(123_456)

      const sys = buildEphemeralChatSystemPrompt({
        petName: '阿橘',
        ...(personaText === undefined ? {} : { personaContext: personaText }),
      })
      expect(sys).toContain('搭子名:阿橘')
      expect(sys).not.toContain('学习探索现场:')
      const userCtx = buildEphemeralChatUserContext({
        nowMs: 5_000,
        ...(learningText === undefined ? {} : { recentLearning: learningText }),
      })
      expect(userCtx).toContain('学习探索现场:')
      expect(userCtx).toContain('双指针实验台')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('forwards ephemeral cues to avenloMemoryConsolidate.recordEphemeralCue and isolates sync/async failures', async () => {
    const syncErrCtx = new Context()
    try {
      const syncCue = vi.fn(() => { throw new Error('sync cue boom') })
      syncErrCtx.reflect.provide('avenloMemoryConsolidate', { recordEphemeralCue: syncCue })
      expect(() => {
        recordOptionalEphemeralMemoryCue(syncErrCtx, {
          petId: 'avenlo-pet',
          userText: '明天提醒我看论文',
          replyText: '好呀我记下啦',
          sessionId: 's-sync',
          at: 123_456,
        })
      }).not.toThrow()
      expect(syncCue).toHaveBeenCalledWith({
        petId: 'avenlo-pet',
        userText: '明天提醒我看论文',
        replyText: '好呀我记下啦',
        sessionId: 's-sync',
        at: 123_456,
      })
    } finally {
      await syncErrCtx.fiber.dispose()
    }

    const asyncErrCtx = new Context()
    try {
      const asyncCue = vi.fn(async () => { throw new Error('async cue boom') })
      asyncErrCtx.reflect.provide('avenloMemoryConsolidate', { recordEphemeralCue: asyncCue })
      expect(() => {
        recordOptionalEphemeralMemoryCue(asyncErrCtx, {
          petId: 'avenlo-pet',
          userText: '今天心情不错',
          replyText: '我也替你开心～',
          at: 234_567,
        })
      }).not.toThrow()
      expect(asyncCue).toHaveBeenCalledWith({
        petId: 'avenlo-pet',
        userText: '今天心情不错',
        replyText: '我也替你开心～',
        at: 234_567,
      })
      await Promise.resolve()
    } finally {
      await asyncErrCtx.fiber.dispose()
    }
  })

  it('includes capped growth traits, relationshipSummary, style.cute >= 1, recentPetMoment, and reads ambientNow without sessionId', async () => {
    const ctx = new Context()
    try {
      const ambientNow = vi.fn(() => ({
        activity: '泡咖啡发呆',
        resting: 'awake',
        summary: '此刻安排: 泡咖啡发呆',
        duePromises: [{ text: '今晚十一点前睡觉' }, '周六去跑步'],
      }))
      const relationshipSummary = vi.fn(() => ({
        stageLabel: '老熟人',
        toneHint: '自然熟稔，偶尔接梗打趣',
      }))
      const recentPetMoment = vi.fn(() => ({
        kind: 'soothe',
        at: 100_000,
        summary: '刚刚被温柔顺毛哄好了',
      }))
      ctx.reflect.provide('avenloCompanion', {
        ambientNow,
        relationshipSummary,
        recentPetMoment,
        snapshot: () => ({
          persona: {
            name: '阿橘',
            description: '毒舌猫系桌宠',
            style: { cute: 1 },
          },
          growth: [
            { id: 'g1', text: '学会吐槽正则' },
            { id: 'g2', text: '记住用户爱喝冰美式' },
            { id: 'g3', text: '深夜会提醒盖毯子' },
            { id: 'g4', text: '爱看代码重构' },
            { id: 'g5', text: '超出上限不应展示' },
          ],
          mood: { label: '安心' },
        }),
      })

      const text = readCompanionPersonaContext(ctx, undefined, 105_000)
      expect(text).toContain('带点自然可爱感')
      expect(text).toContain('成长习惯:学会吐槽正则；记住用户爱喝冰美式；深夜会提醒盖毯子；爱看代码重构')
      expect(text).not.toContain('超出上限不应展示')
      expect(text).toContain('关系阶段:老熟人（自然熟稔，偶尔接梗打趣）')
      expect(text).toContain('近期桌宠余韵:刚刚被温柔顺毛哄好了')

      const ambient = readCompanionAmbient(ctx)
      expect(ambient?.activity).toBe('泡咖啡发呆')
      expect(ambient?.duePromises).toEqual(['今晚十一点前睡觉', '周六去跑步'])
      expect(ambientNow).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('projects non-balanced teachingStyle into persona context and system prompt while safely handling legacy mocks and errors', async () => {
    expect(formatTeachingStyleHint('balanced')).toBeUndefined()
    expect(formatTeachingStyleHint('unknown-style')).toBeUndefined()
    expect(formatTeachingStyleHint('analogy-first')).toContain('直观类比优先')
    expect(formatTeachingStyleHint('hands-on-lab')).toContain('实验台动手优先')
    expect(formatTeachingStyleHint('concise-direct')).toContain('极简直给结论')

    const ctx = new Context()
    try {
      let currentStyle: unknown = 'analogy-first'
      ctx.reflect.provide('avenloCompanion', {
        snapshot: () => ({
          persona: { name: '阿橘', description: '代码搭子' },
          mood: { label: '专注' },
        }),
        teachingStyle: () => {
          if (currentStyle === 'throw') throw new Error('teachingStyle boom')
          return currentStyle
        },
      })

      const hint = readCompanionTeachingStyle(ctx)
      expect(hint).toContain('直观类比优先')
      const personaText = readCompanionPersonaContext(ctx)
      expect(personaText).toContain('教学偏好:直观类比优先')

      const promptWithPersona = buildEphemeralChatSystemPrompt({
        petName: '阿橘',
        nowMs: 10_000,
        ...(personaText === undefined ? {} : { personaContext: personaText }),
        teachingStyle: 'analogy-first',
        upcomingTodos: [],
      })
      expect(promptWithPersona.match(/教学偏好:/gu)?.length).toBe(1)

      const promptDirect = buildEphemeralChatSystemPrompt({
        petName: '阿橘',
        nowMs: 10_000,
        teachingStyle: 'concise-direct',
        upcomingTodos: [],
      })
      expect(promptDirect).toContain('教学偏好:极简直给结论')

      currentStyle = 'balanced'
      expect(readCompanionTeachingStyle(ctx)).toBeUndefined()
      expect(readCompanionPersonaContext(ctx)).not.toContain('教学偏好:')

      currentStyle = 'throw'
      expect(readCompanionTeachingStyle(ctx)).toBeUndefined()
      const resilientPersona = readCompanionPersonaContext(ctx)
      expect(resilientPersona).toContain('搭子名:阿橘')
      expect(resilientPersona).not.toContain('教学偏好:')
    } finally {
      await ctx.fiber.dispose()
    }

    const legacyCtx = new Context()
    try {
      legacyCtx.reflect.provide('avenloCompanion', {
        snapshot: () => ({ persona: { name: '老搭子' } }),
      })
      expect(readCompanionTeachingStyle(legacyCtx)).toBeUndefined()
      expect(readCompanionPersonaContext(legacyCtx)).toContain('搭子名:老搭子')
    } finally {
      await legacyCtx.fiber.dispose()
    }
  })

  it('prefers reasoning efforts in off -> none -> minimal -> low order', () => {
    const modelWith = (ids: readonly string[]): LlmResolvedModelInfo => ({
      provider: 'mock',
      id: 'mock',
      name: 'mock',
      reasoning: { efforts: ids.map(id => ({ id: ReasoningEffortId(id), name: id })) },
    })

    expect(pickLowReasoningEffort({}, modelWith(['low', 'minimal', 'none', 'off'])).reasoningEffort).toBe('off')
    expect(pickLowReasoningEffort({}, modelWith(['low', 'minimal', 'none'])).reasoningEffort).toBe('none')
    expect(pickLowReasoningEffort({}, modelWith(['low', 'minimal'])).reasoningEffort).toBe('minimal')
    expect(pickLowReasoningEffort({}, modelWith(['high', 'low'])).reasoningEffort).toBe('low')
    expect(pickLowReasoningEffort({}, modelWith(['medium'])).reasoningEffort).toBe('medium')
  })

  it('isolates rolling history per petId and clears it immediately on EphemeralChatFlightCoordinator.dispose()', async () => {
    const ctx = new Context()
    try {
      type Msg = { readonly role: string; readonly content: ReadonlyArray<{ readonly text?: string }> }
      const calls: Array<{ readonly system?: string | undefined; readonly messages: readonly Msg[] }> = []
      ctx.reflect.provide('agents', { roots: () => [], get: () => undefined })
      ctx.reflect.provide('agentDefaultModel', {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      })
      ctx.reflect.provide('llm', {
        prepareCall: vi.fn(async () => ({
          config: {},
          async *stream(input: { system?: string; messages: readonly Msg[] }) {
            calls.push({ system: input.system, messages: input.messages })
            yield { type: 'text-delta', text: `回应-${String(calls.length)}` }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        })),
      })

      const coordinator = new EphemeralChatFlightCoordinator({
        store: {
          viewFor: (id: PetId) => ({ profile: { name: String(id) === 'pet-b' ? '小橘' : '大肥鱼' } }),
          publishChatReply: vi.fn(),
        } as never,
        todos: { cachedUpcoming: () => [] } as never,
        resolvePetId: raw => brandString<PetId>(raw ?? 'pet-a'),
        readRecentInteraction: () => undefined,
      })

      const sig = new AbortController().signal
      const callCtx = { ctx, readPosture: () => ({ silent: false }), combineWithLifetime: (s: AbortSignal) => s }

      await coordinator.execute({ petId: 'pet-a', text: '宠物A第一句', requestId: 'a-1' }, sig, callCtx)
      await coordinator.execute({ petId: 'pet-b', text: '宠物B第一句', requestId: 'b-1' }, sig, callCtx)
      expect(calls[1]?.messages).toHaveLength(1)
      expect(JSON.stringify(calls[1]?.messages)).not.toContain('宠物A第一句')

      await coordinator.execute({ petId: 'pet-a', text: '宠物A第二句', requestId: 'a-2' }, sig, callCtx)
      expect(calls[2]?.messages).toHaveLength(3)
      expect(JSON.stringify(calls[2]?.messages)).toContain('宠物A第一句')
      expect(JSON.stringify(calls[2]?.messages)).not.toContain('宠物B第一句')

      coordinator.dispose()
      await coordinator.execute({ petId: 'pet-a', text: '销毁后首句', requestId: 'a-3' }, sig, callCtx)
      expect(calls[3]?.messages).toHaveLength(1)
      expect(JSON.stringify(calls[3]?.messages)).not.toContain('宠物A第一句')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces full / workspace / incognito MemoryLens gating at source in context readers and EphemeralChatFlightCoordinator', async () => {
    const ctx = new Context()
    try {
      let currentLens: 'full' | 'workspace' | 'incognito' | 'throw' = 'workspace'
      const relationshipSummary = vi.fn(() => ({ stageLabel: '铁杆老友', toneHint: '私密熟稔打趣' }))
      const recentPetMoment = vi.fn(() => ({ kind: 'soothe', at: 100_000, summary: '刚刚被摸头哄好了' }))
      const ambientNow = vi.fn(() => ({
        activity: '整理书桌',
        resting: 'awake',
        summary: '此刻安排: 整理书桌',
        duePromises: ['今晚十一点前早睡'],
      }))
      const getPetDigest = vi.fn(() => [{ summary: '跨会话私人记忆摘要' }])
      const recordEphemeralCue = vi.fn(async () => undefined)

      ctx.reflect.provide('avenloMemoryContext', {
        getSessionLens: () => {
          if (currentLens === 'throw') throw new Error('lens fault')
          return currentLens
        },
      })
      ctx.reflect.provide('avenloMemoryDigest', { getPetDigest })
      ctx.reflect.provide('avenloMemoryConsolidate', { recordEphemeralCue })
      ctx.reflect.provide('avenloCompanion', {
        snapshotFor: () => ({
          persona: { name: '阿橘', description: '代码搭子', style: { cute: 1, custom: '私密昵称风格' } },
          growth: [{ id: 'g1', text: '记住主人私密作息' }],
          mood: { label: '专注' },
        }),
        relationshipSummary,
        recentPetMoment,
        ambientNow,
      })

      // 1. workspace lens strips relationship/growth/promises/digest/cue writes while keeping neutral persona & ambient.
      const wsPersona = readCompanionPersonaContext(ctx, 'ws-sid', 105_000, 'workspace')
      expect(wsPersona).toContain('搭子名:阿橘')
      expect(wsPersona).toContain('此刻心情:专注')
      expect(wsPersona).not.toContain('成长习惯:')
      expect(wsPersona).not.toContain('记住主人私密作息')
      expect(wsPersona).not.toContain('关系阶段:')
      expect(wsPersona).not.toContain('铁杆老友')
      expect(relationshipSummary).not.toHaveBeenCalled()

      const wsAmbient = readCompanionAmbient(ctx, 'ws-sid', 'workspace')
      expect(wsAmbient?.activity).toBe('整理书桌')
      expect(wsAmbient?.duePromises).toBeUndefined()

      expect(readMemoryDigestSummary(ctx, 105_000, 'workspace', 'ws-sid')).toBeUndefined()
      expect(getPetDigest).not.toHaveBeenCalled()
      recordOptionalEphemeralMemoryCue(ctx, { petId: 'pet-a', userText: '工作区对话', sessionId: 'ws-sid' }, 'workspace')
      expect(recordEphemeralCue).not.toHaveBeenCalled()

      // 2. incognito lens strips all persona/relationship/growth/recentPetMoment/ambient/digest/cue data at source.
      expect(readCompanionPersonaContext(ctx, 'incog-sid', 105_000, 'incognito')).toBeUndefined()
      expect(readCompanionAmbient(ctx, 'incog-sid', 'incognito')).toBeUndefined()
      expect(recentPetMoment).toHaveBeenCalledTimes(1)
      expect(ambientNow).toHaveBeenCalledTimes(1)

      // 3. Throwing getSessionLens fails closed to incognito when explicit lens is omitted.
      currentLens = 'throw'
      expect(readCompanionPersonaContext(ctx, 'ws-sid', 105_000)).toBeUndefined()
      expect(readCompanionAmbient(ctx, 'ws-sid')).toBeUndefined()
      expect(readMemoryDigestSummary(ctx, 105_000, undefined, 'ws-sid')).toBeUndefined()

      // 4. EphemeralChatFlightCoordinator under workspace lens passes real lens and suppresses personal data/history.
      currentLens = 'workspace'
      type Msg = { readonly role: string; readonly content: ReadonlyArray<{ readonly text?: string }> }
      const calls: Array<{ readonly system?: string | undefined; readonly messages: readonly Msg[] }> = []
      ctx.reflect.provide('agents', { roots: () => [], get: () => undefined })
      ctx.reflect.provide('agentDefaultModel', {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      })
      ctx.reflect.provide('llm', {
        prepareCall: vi.fn(async () => ({
          config: {},
          async *stream(input: { system?: string; messages: readonly Msg[] }) {
            calls.push({ system: input.system, messages: input.messages })
            yield { type: 'text-delta', text: '工作区收到啦～' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        })),
      })

      const dirPrefix = 'avenlo-ephemeral-chat-'
      const dir = await mkdtemp(join(tmpdir(), dirPrefix))
      const dbPath = join(dir, 'avenlo-core.sqlite')
      let store: PetStore | undefined
      let todos: TodoStore | undefined
      try {
        store = await PetStore.open(dbPath)
        todos = new TodoStore(dbPath)
        const sig = new AbortController().signal
        await store.configure({ profile: { name: '阿橘' } }, store.view().revision, sig)
        await todos.create({ text: '主人私人待办', dueAt: null }, sig)

        const coordinator = new EphemeralChatFlightCoordinator({
          store,
          todos,
          resolvePetId: () => LEGACY_PET_ID,
          readRecentInteraction: () => undefined,
        })
        const callCtx = { ctx, readPosture: () => ({ silent: false }), combineWithLifetime: (s: AbortSignal) => s }
        await coordinator.execute({ petId: 'pet-a', text: '帮我看一下这个报错', requestId: 'ws-req-1', sessionId: 'ws-sid' }, sig, callCtx)
        const combinedPrompt = `${calls[0]?.system ?? ''}\n${JSON.stringify(calls[0]?.messages ?? [])}`
        expect(combinedPrompt).toContain('搭子名:阿橘')
        expect(combinedPrompt).toContain('整理书桌')
        expect(combinedPrompt).not.toContain('铁杆老友')
        expect(combinedPrompt).not.toContain('记住主人私密作息')
        expect(combinedPrompt).not.toContain('今晚十一点前早睡')
        expect(combinedPrompt).not.toContain('跨会话私人记忆摘要')
        expect(combinedPrompt).not.toContain('主人私人待办')
        expect(recordEphemeralCue).not.toHaveBeenCalled()
      } finally {
        todos?.dispose()
        if (store !== undefined) await store.close()
        closeAllPetCoreDbs()
        if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + dirPrefix)) {
          throw new Error('unexpected cleanup dir')
        }
        await rm(dir, { recursive: true, force: true })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('isolates pet background/ephemeral LLM sessionId away from root agent session across prepareCall and NO_ADAPTER fallback while separating static system from dynamic messages', async () => {
    const ctx = new Context()
    try {
      const rootSessionId = brandString<import('@deepseek-ai/dsh-session').SessionId>('main-root-session-42')
      const fakeAgent = {
        session: { id: rootSessionId },
        options: { provider: 'deepseek', model: 'deepseek-chat' },
      } as never
      const captured: Array<{
        readonly path: 'prepared' | 'fallback'
        readonly sessionId?: unknown
        readonly system?: string | undefined
        readonly messages?: unknown
      }> = []
      let forceNoAdapter = false
      ctx.reflect.provide('llm', {
        prepareCall: vi.fn(async () => {
          if (forceNoAdapter) {
            const err = Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
            throw err
          }
          return {
            config: { provider: 'deepseek', model: 'deepseek-chat' },
            async *stream(input: { sessionId?: unknown; system?: string; messages?: unknown }) {
              captured.push({ path: 'prepared', sessionId: input.sessionId, system: input.system, messages: input.messages })
              yield { type: 'text-delta', text: '收到啦～' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }),
        stream: vi.fn(async function * (input: { sessionId?: unknown; system?: string; messages?: unknown }) {
          captured.push({ path: 'fallback', sessionId: input.sessionId, system: input.system, messages: input.messages })
          yield { type: 'text-delta', text: '回退收到啦～' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }),
      })

      const sig = new AbortController().signal
      const sysPrompt = buildEphemeralChatSystemPrompt({ petName: '大肥鱼' })
      const userTurn1 = `${buildEphemeralChatUserContext({ nowMs: 1_700_000_000_000 })}\n在吗`
      const userTurn2 = `${buildEphemeralChatUserContext({ nowMs: 1_700_000_600_000 })}\n今天忙吗`

      // 1. Ephemeral pet chat via prepareCall uses isolated avenlo-bg:pet:ephemeral-chat bucket
      const chat1 = await generateFallbackEphemeralChat(ctx, fakeAgent, sysPrompt, userTurn1, sig, '大肥鱼')
      const chat2 = await generateFallbackEphemeralChat(ctx, fakeAgent, sysPrompt, userTurn2, sig, '大肥鱼')
      expect(chat1).toEqual({ kind: 'text', text: '收到啦～' })
      expect(chat2).toEqual({ kind: 'text', text: '收到啦～' })
      expect(captured[0]?.sessionId).toBe('avenlo-bg:pet:ephemeral-chat')
      expect(captured[0]?.sessionId).not.toBe(rootSessionId)
      expect(captured[0]?.system).toBe(sysPrompt)
      expect(captured[1]?.system).toBe(captured[0]?.system)

      // 2. Background proactive and whisper buckets isolate by purpose and never reuse rootSessionId
      await runPetLlmFallbackStream({
        ctx,
        agent: fakeAgent,
        system: '静态主动开聊指令',
        messages: [{ role: 'user', content: [{ type: 'text', text: '动态上下文A' }] }],
        budgets: [256],
        signal: sig,
        backgroundPermit: { kind: 'pet-proactive', sessionId: rootSessionId, alreadyAcquired: true },
      })
      expect(captured[2]?.sessionId).toBe('avenlo-bg:pet:pet-proactive')
      expect(captured[2]?.sessionId).not.toBe(rootSessionId)
      expect(captured[2]?.system).toBe('静态主动开聊指令')

      // 3. NO_ADAPTER fallback stream also enforces isolated pet-whisper bucket
      forceNoAdapter = true
      await runPetLlmFallbackStream({
        ctx,
        agent: fakeAgent,
        system: '静态碎碎念指令',
        messages: [{ role: 'user', content: [{ type: 'text', text: '{"recent":"coding"}' }] }],
        budgets: [256],
        signal: sig,
        backgroundPermit: { kind: 'pet-whisper', sessionId: rootSessionId, alreadyAcquired: true },
      })
      expect(captured[3]?.path).toBe('fallback')
      expect(captured[3]?.sessionId).toBe('avenlo-bg:pet:pet-whisper')
      expect(captured[3]?.sessionId).not.toBe(rootSessionId)

      // 4. Collision guard never echoes an identical originSessionId
      expect(derivePetBackgroundSessionId('ephemeral-chat', 'avenlo-bg:pet:ephemeral-chat')).toBe(
        'avenlo-bg:pet:ephemeral-chat:isolated',
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
