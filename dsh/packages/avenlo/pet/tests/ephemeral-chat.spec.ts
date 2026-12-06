import { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import {
  buildEphemeralChatSystemPrompt,
  formatTeachingStyleHint,
  formatTemporalGroundingLine,
  pickLowReasoningEffort,
  readCompanionAmbient,
  readCompanionLearningSignal,
  readCompanionPersonaContext,
  readCompanionTeachingStyle,
  readMemoryDigestSummary,
  recordOptionalEphemeralMemoryCue,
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

  it('embeds current time, mood, tactile afterglow, and todos in system prompt', () => {
    const nowMs = new Date('2026-11-26T15:30:00+08:00').getTime()
    const prompt = buildEphemeralChatSystemPrompt({
      petName: '大肥鱼',
      nowMs,
      lastTurnAt: nowMs - 5 * 60_000,
      moodLabel: '心情暖洋洋',
      recentTactile: '刚刚被温柔摸了摸头',
      ambientSummary: '下午推进中',
      upcomingTodos: ['整理桌面'],
    })
    expect(prompt).toContain('15:30')
    expect(prompt).toContain('约 5 分钟前')
    expect(prompt).toContain('心情暖洋洋')
    expect(prompt).toContain('刚刚被温柔摸了摸头')
    expect(prompt).toContain('搭子自身模拟日常（仅虚拟小屋背景，非用户日程）:下午推进中')
    expect(prompt).toContain('用户个人待办:整理桌面')
    expect(prompt).toContain('一切以用户为准')
    expect(prompt).toContain('严禁输出括号动作或神态描写')

    const customPrompt = buildEphemeralChatSystemPrompt({
      petName: '小橘',
      nowMs,
      upcomingTodos: [],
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
        nowMs: 5_000,
        ...(personaText === undefined ? {} : { personaContext: personaText }),
        ...(learningText === undefined ? {} : { recentLearning: learningText }),
        upcomingTodos: [],
      })
      expect(sys).toContain('学习探索现场:')
      expect(sys).toContain('双指针实验台')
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
})
