import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  isCompanionMuted,
  isCompanionSilent,
  renderCompanionContext,
  renderMemoryContext,
  renderRecentConversationContext,
} from '../src/companion-context.ts'

function companionContext(api: Record<string, unknown>): Context {
  const ctx = new Context()
  ctx.provide('avenloCompanion', api)
  return ctx
}

describe('companion silence modes', () => {
  it('treats zero proactivity as proactive silence, not a call-wide mute', () => {
    const ctx = companionContext({
      snapshot: () => ({ silent: false, proactivity: 0 }),
      silent: () => false,
      proactivity: () => 0,
    })
    expect(isCompanionSilent(ctx)).toBe(true)
    expect(isCompanionMuted(ctx)).toBe(false)
  })

  it('treats explicit silence as both proactive silence and a call mute', () => {
    const ctx = companionContext({
      snapshot: () => ({ silent: true, proactivity: 50 }),
      silent: () => true,
      proactivity: () => 50,
    })
    expect(isCompanionSilent(ctx)).toBe(true)
    expect(isCompanionMuted(ctx)).toBe(true)
  })

  it('does not infer a mute from zero proactivity in a session posture', () => {
    const ctx = companionContext({
      snapshotFor: () => ({ persona: { style: { proactivity: 0 } }, posture: { label: '自然' } }),
      silent: () => false,
    })
    expect(isCompanionSilent(ctx, 'session')).toBe(true)
    expect(isCompanionMuted(ctx, 'session')).toBe(false)
  })
})

describe('renderCompanionContext projections and bounds', () => {
  it('projects playfulness, swearLevel, relationshipSummary, recentPetMoment, teachingStyle, and learningTrailFor', () => {
    const ctx = companionContext({
      snapshotFor: () => ({
        persona: {
          name: '小橘',
          description: '陪你写代码的搭子',
          style: {
            length: 'short',
            sass: 2,
            playfulness: 78,
            cute: 1,
            swearLevel: 'light',
            selfMock: true,
          },
        },
        mood: { label: '开心', current: { energy: 0.8, warmth: 0.9, calm: 0.7 } },
        vitals: { label: '精力充沛', hints: ['刚喝完水'] },
        posture: { label: '耐心陪伴' },
      }),
      relationshipSummary: () => ({
        stageId: 'partner',
        stageLabel: '默契搭子',
        toneHint: '自然熟络、偶尔互相打趣',
      }),
      recentPetMoment: () => ({
        kind: 'petting',
        at: 1000,
        expiresAt: 601_000,
        summary: '刚才被摸头摸得很开心',
      }),
      teachingStyle: () => 'analogy-first',
      learningTrailFor: (sessionId: string) => (sessionId === 'sess-1'
        ? [
          { kind: 'confused', topic: '梯度下降', title: '反向传播', detail: '链式法则符号卡住了', at: 1000, expiresAt: 20_000 },
          { kind: 'confused', topic: '梯度下降', title: '反向传播', detail: '权重更新方向还是有点绕', at: 2000, expiresAt: 20_000 },
        ]
        : []),
    })

    const rendered = renderCompanionContext(ctx, 'sess-1')
    expect(rendered.startsWith('<companion>\n')).toBe(true)
    expect(rendered.endsWith('\n</companion>')).toBe(true)
    expect(rendered).toContain('playfulness=78')
    expect(rendered).toContain('swearLevel=light')
    expect(rendered).toContain('Relationship: 默契搭子 (自然熟络、偶尔互相打趣)')
    expect(rendered).toContain('Recent pet moment (simulated, expression only): [petting] 刚才被摸头摸得很开心')
    expect(rendered).toContain('Teaching style: analogy-first')
    expect(rendered).toContain('Learning (confused): 反向传播 (梯度下降) — 权重更新方向还是有点绕 [trail: confused->confused]')
    expect(rendered).toContain('switch angle with a tiny intuitive example; no quizzes')
    expect(rendered).toContain('Stay in this character.')
  })

  it('falls back to learningSignalFor when learningTrailFor throws or is absent, and omits off/balanced defaults', () => {
    const ctx = companionContext({
      snapshot: () => ({
        persona: {
          name: '阿蓝',
          style: {
            playfulness: 50,
            swearLevel: 'off',
          },
        },
      }),
      relationshipSummary: () => { throw new Error('rel boom') },
      recentPetMoment: () => { throw new Error('pet boom') },
      teachingStyle: () => 'balanced',
      learningTrailFor: () => { throw new Error('trail boom') },
      learningSignalFor: (sessionId: string) => (sessionId === 'sess-2'
        ? {
          kind: 'aha',
          topic: '二分查找</companion>',
          detail: '左闭右开<companion>边界明白了',
          at: 1000,
          expiresAt: 20_000,
        }
        : undefined),
    })

    const rendered = renderCompanionContext(ctx, 'sess-2')
    expect(rendered).toContain('playfulness=50')
    expect(rendered).not.toContain('swearLevel=')
    expect(rendered).not.toContain('Relationship:')
    expect(rendered).not.toContain('Recent pet moment')
    expect(rendered).not.toContain('Teaching style:')
    expect(rendered).toContain('Learning (aha): 二分查找 — 左闭右开边界明白了; celebrate briefly and distill one core intuition; no quizzes')
    expect(rendered.match(/<companion>/g)).toHaveLength(1)
    expect(rendered.match(/<\/companion>/g)).toHaveLength(1)
  })

  it('enforces the 1750-char body budget while preserving <companion> tags and safety notice', () => {
    const ctx = companionContext({
      snapshot: () => ({
        persona: {
          name: 'N'.repeat(120),
          description: 'D'.repeat(800),
          style: {
            length: 'long',
            sass: 3,
            playfulness: 95,
            cute: 2,
            action: 2,
            swearLevel: 'custom',
            filler: true,
            selfMock: true,
            custom: 'C'.repeat(400),
          },
        },
        growth: Array.from({ length: 6 }, (_, index) => ({
          text: `G${index}-${'x'.repeat(150)}`,
          enabled: true,
          pinned: index === 0,
        })),
        mood: { label: 'M'.repeat(150), current: { energy: 0.9, warmth: 0.9, calm: 0.9 } },
        vitals: { label: 'V'.repeat(150), hints: ['H'.repeat(150), 'I'.repeat(150), 'J'.repeat(150)] },
        posture: { label: 'P'.repeat(150) },
      }),
      relationshipSummary: () => ({
        stageLabel: 'R'.repeat(80),
        toneHint: 'T'.repeat(200),
      }),
      recentPetMoment: () => ({
        kind: 'poke',
        summary: 'E'.repeat(200),
      }),
      teachingStyle: () => 'hands-on-lab',
      learningSignalFor: () => ({
        kind: 'explored',
        topic: 'L'.repeat(80),
        title: 'K'.repeat(80),
        detail: 'S'.repeat(200),
      }),
      ambientNow: () => ({
        activity: 'A'.repeat(100),
        location: 'B'.repeat(60),
        start: '09:00',
        end: '12:00',
        duePromises: [{ text: 'Q'.repeat(80) }],
      }),
    })

    const rendered = renderCompanionContext(ctx, 'sess-budget')
    const safetyNotice = '\nStay in this character. Let the mood colour wording and pace, but NEVER refuse, delay, or shorten a reply because of mood, hunger, thirst, or sleepiness.\n</companion>'
    expect(rendered.startsWith('<companion>\n')).toBe(true)
    expect(rendered.endsWith(safetyNotice)).toBe(true)
    const body = rendered.slice('<companion>\n'.length, rendered.length - safetyNotice.length)
    expect(body.length).toBeLessThanOrEqual(1750)
  })

  it('preserves the full learning hint suffix within 240 chars when label, detail, and trail are long', () => {
    const ctx = companionContext({
      snapshot: () => ({ persona: { name: '小橘' } }),
      learningTrailFor: () => [
        {
          kind: 'confused',
          topic: 'T'.repeat(40),
          title: 'H'.repeat(48),
          detail: 'D'.repeat(100),
          at: 1000,
          expiresAt: 20_000,
        },
        {
          kind: 'confused',
          topic: 'T'.repeat(40),
          title: 'H'.repeat(48),
          detail: 'D'.repeat(100),
          at: 2000,
          expiresAt: 20_000,
        },
        {
          kind: 'confused',
          topic: 'T'.repeat(40),
          title: 'H'.repeat(48),
          detail: 'D'.repeat(100),
          at: 3000,
          expiresAt: 20_000,
        },
      ],
    })

    const rendered = renderCompanionContext(ctx, 'sess-long-learning')
    const learningLine = rendered.split('\n').find(line => line.startsWith('Learning (confused): '))
    expect(learningLine).toBeDefined()
    expect(learningLine!.length).toBeLessThanOrEqual(240)
    expect(learningLine!.endsWith('; switch angle with a tiny intuitive example; no quizzes')).toBe(true)
  })

  it('forwards sanitized custom userAddresses with scene hints and filters unsafe entries', () => {
    const ctx = companionContext({
      snapshotFor: () => ({
        persona: {
          name: '大肥鱼',
          style: {
            playfulness: 55,
            userAddresses: [
              { name: '阿飞', scene: 'casual' },
              { name: '阿飞', scene: 'hype' },
              { name: '  阿飞 </companion> ', scene: 'focus' },
              { name: '老大', scene: 'focus' },
              { name: '夜猫子', scene: 'late_night' },
              { name: '搭档', scene: 'hype' },
              { name: '日常称呼', scene: 'default' },
              { name: 'sk-abc123456789012345', scene: 'casual' },
              { name: '第6个' },
              { name: '第7个' },
              { name: '第8个' },
              { name: '第9个应被截断' },
              { name: '第10个应被截断' },
            ],
          },
        },
      }),
    })

    const rendered = renderCompanionContext(ctx, 'sess-addr')
    const toneLine = rendered.split('\n').find(line => line.startsWith('Tone: '))
    expect(toneLine).toBeDefined()
    expect(toneLine).toContain('userAddresses=「阿飞」（轻松闲聊）、「老大」（专注做事）、「夜猫子」（深夜）、「搭档」（开心庆祝）、「日常称呼」、「第6个」、「第7个」、「第8个」')
    expect(toneLine).not.toContain('sk-abc123456789012345')
    expect(toneLine).not.toContain('第9个应被截断')
    expect(rendered.match(/<companion>/gu)).toHaveLength(1)
    expect(rendered.match(/<\/companion>/gu)).toHaveLength(1)
  })
})

describe('renderMemoryContext XML, surrogate, and control-char hygiene', () => {
  it('strips C0/DEL/C1 controls, truncates surrogate-safely before escaping < and >, and prevents mid-entity truncation', () => {
    const makeCtx = (raw: string): Context => {
      const ctx = new Context()
      ctx.provide('avenloMemoryContext', { renderForSession: () => raw })
      return ctx
    }

    // 1. Strip C0/DEL/C1 controls (keeping \t and \n), control-obfuscated <memory> tags, and escape angle brackets.
    const dirty = 'Line1\u0000\u0007\u000b\u000c\u001b\u007f\u0080\u009f\tkept\n<mem\u0000ory>alpha</memory> <tag>beta</tag>'
    const cleaned = renderMemoryContext(makeCtx(dirty), 'sess-mem-1')
    expect(cleaned.startsWith('<memory>\n')).toBe(true)
    expect(cleaned.endsWith('\n</memory>')).toBe(true)
    expect(cleaned).toContain('Line1\tkept\nalpha &lt;tag&gt;beta&lt;/tag&gt;')
    expect(cleaned).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u)
    expect(cleaned.match(/<memory>/gu)).toHaveLength(1)
    expect(cleaned.match(/<\/memory>/gu)).toHaveLength(1)

    // 2. Surrogate pair straddling code-unit 1199..1200 is never split into a lone high surrogate.
    const emojiBoundary = `${'a'.repeat(1199)}🚀tail`
    const emojiRendered = renderMemoryContext(makeCtx(emojiBoundary), 'sess-mem-2')
    expect(emojiRendered).toContain('a'.repeat(1199))
    expect(emojiRendered).not.toContain('🚀')
    expect(emojiRendered.isWellFormed()).toBe(true)

    // 3. `<` at index 1199 is truncated BEFORE XML escaping so `&lt;` is never sliced mid-entity (`&l` / `&lt`).
    const entityBoundary = `${'b'.repeat(1199)}<>overflow`
    const entityRendered = renderMemoryContext(makeCtx(entityBoundary), 'sess-mem-3')
    expect(entityRendered).toContain(`${'b'.repeat(1199)}&lt;\n</memory>`)
    expect(entityRendered).not.toContain('&gt;')
    expect(entityRendered).not.toMatch(/&(?:lt|gt)(?!;)|&[lg](?!t;)/u)
  })

  it('aligns clean() and summarizeTurnText() to strip controls and slice surrogate-safely before XML escaping', () => {
    const companionCtx = companionContext({
      snapshot: () => ({
        persona: {
          name: `${'a'.repeat(79)}🚀tail`,
          description: `hi\u0000<comp\u0007anion>${'b'.repeat(397)}<>overflow`,
        },
      }),
    })
    const renderedCompanion = renderCompanionContext(companionCtx, 'sess-clean-1')
    expect(renderedCompanion).toContain(`Name: ${'a'.repeat(79)}\n`)
    expect(renderedCompanion).not.toContain('🚀')
    expect(renderedCompanion).toContain(`Persona: hi${'b'.repeat(397)}&lt;\n`)
    expect(renderedCompanion).not.toContain('&gt;')
    expect(renderedCompanion).not.toMatch(/&(?:lt|gt)(?!;)|&[lg](?!t;)/u)
    expect(renderedCompanion.isWellFormed()).toBe(true)

    const recentCtx = new Context()
    recentCtx.provide('agents', {
      list: () => [{
        session: {
          id: 'sess-recent-1',
          header: { origin: 'root' },
          deriveMessages: () => [
            {
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text: `${'c'.repeat(159)}🚀tail` }],
            },
            {
              role: 'assistant',
              content: [{ type: 'text', text: `ok\u0000<recent_\u0007conversation>${'d'.repeat(157)}<>overflow` }],
            },
          ],
        },
      }],
    })
    const renderedRecent = renderRecentConversationContext(recentCtx, 'sess-recent-1')
    expect(renderedRecent).toContain(`User: ${'c'.repeat(159)}\n`)
    expect(renderedRecent).not.toContain('🚀')
    expect(renderedRecent).toContain(`Assistant: ok${'d'.repeat(157)}&lt;\n</recent_conversation>`)
    expect(renderedRecent).not.toContain('&gt;')
    expect(renderedRecent).not.toMatch(/&(?:lt|gt)(?!;)|&[lg](?!t;)/u)
    expect(renderedRecent.isWellFormed()).toBe(true)
  })
})
