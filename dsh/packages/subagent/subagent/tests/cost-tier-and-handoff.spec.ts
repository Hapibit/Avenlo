import { describe, expect, it } from 'vitest'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  boundSubagentResultBlocks,
  boundSubagentResultText,
  DEFAULT_LIGHT_TIER_MAX_TOKENS,
  DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
  isSubagentCostTier,
  resolveChildAgentOptions,
  resolveTierAgentOptions,
  type SubagentTierRoutes,
} from '../src/index.ts'
import { clampReasoningEffort } from '../src/cost-tier.ts'
import { createSettlementMessage } from '../src/continuation-messages.ts'

function parentAgent(options: AgentOptions): Agent {
  const id = SessionId('tier-parent')
  return {
    id,
    options,
    session: Session.create(id),
  } as Agent
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xDC00 || next > 0xDFFF) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

describe('isSubagentCostTier', () => {
  it('accepts only the closed cost-tier vocabulary', () => {
    expect(isSubagentCostTier('light')).toBe(true)
    expect(isSubagentCostTier('standard')).toBe(true)
    expect(isSubagentCostTier('heavy')).toBe(true)
    expect(isSubagentCostTier('fast')).toBe(false)
    expect(isSubagentCostTier('')).toBe(false)
    expect(isSubagentCostTier(undefined)).toBe(false)
    expect(isSubagentCostTier(null)).toBe(false)
    expect(isSubagentCostTier(42)).toBe(false)
  })
})

describe('resolveTierAgentOptions', () => {
  const flagshipParent: AgentOptions = {
    provider: 'alpha',
    model: 'flagship',
    reasoningEffort: ReasoningEffortId('high'),
    maxTokens: 16_384,
  }

  it('preserves 100% existing inheritance when tier is omitted', () => {
    const routes: SubagentTierRoutes = {
      light: { provider: 'fast', model: 'mini', reasoningEffort: ReasoningEffortId('low'), maxTokens: 1_024 },
    }
    const resolved = resolveTierAgentOptions(flagshipParent, undefined, routes)
    expect(resolved).toEqual(flagshipParent)
    expect(resolved).not.toBe(flagshipParent)
    expect(resolveTierAgentOptions({}, undefined, routes)).toEqual({})
  })

  it('downgrades reasoning effort to low and caps maxTokens conservatively on light tier', () => {
    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('high'),
    }, 'light')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'low',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })

    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('xhigh'),
      maxTokens: 32_768,
    }, 'light')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'low',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })

    // Preserves a smaller parent maxTokens ceiling without widening it.
    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 512,
    }, 'light')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'low',
      maxTokens: 512,
    })
  })

  it('resolves concrete tier efforts when parentEffort is undefined, preserves off/minimal/low on light, and strips effort for non-reasoning supportedEfforts', () => {
    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
    }, 'light')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'low',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })

    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'non-reasoning',
    }, 'light', undefined, [])).toEqual({
      provider: 'alpha',
      model: 'non-reasoning',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
    })

    for (const lowEffort of ['off', 'none', 'minimal', 'low'] as const) {
      expect(resolveTierAgentOptions({
        provider: 'alpha',
        model: 'flagship',
        reasoningEffort: ReasoningEffortId(lowEffort),
      }, 'light').reasoningEffort).toBe(lowEffort)
    }
  })

  it('downgrades high/xhigh/max effort to medium on standard tier, resolves medium when parentEffort is undefined, and preserves lower efforts', () => {
    for (const highEffort of ['high', 'xhigh', 'max'] as const) {
      expect(resolveTierAgentOptions({
        provider: 'alpha',
        model: 'flagship',
        reasoningEffort: ReasoningEffortId(highEffort),
        maxTokens: 8_192,
      }, 'standard')).toEqual({
        provider: 'alpha',
        model: 'flagship',
        reasoningEffort: 'medium',
        maxTokens: 8_192,
      })
    }

    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('low'),
    }, 'standard')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'low',
    })

    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
    }, 'standard')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'medium',
    })

    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'non-reasoning',
    }, 'standard', undefined, [])).toEqual({
      provider: 'alpha',
      model: 'non-reasoning',
    })
  })

  it('preserves full parent flagship model and reasoning effort on heavy tier', () => {
    expect(resolveTierAgentOptions({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('xhigh'),
      maxTokens: 32_768,
    }, 'heavy')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'xhigh',
      maxTokens: 32_768,
    })
  })

  it('applies configured tierRoutes overrides and clears inherited effort when route changes without explicit tier effort', () => {
    const tierRoutes: SubagentTierRoutes = {
      light: { provider: 'beta', model: 'flash-lite', maxTokens: 2_048 },
      standard: { provider: 'alpha', model: 'balanced', reasoningEffort: ReasoningEffortId('medium') },
      heavy: { provider: 'gamma', model: 'opus-pro', reasoningEffort: ReasoningEffortId('max'), maxTokens: 65_536 },
    }

    // Route changed without tier reasoningEffort -> clears parent's route-owned effort.
    expect(resolveTierAgentOptions(flagshipParent, 'light', tierRoutes)).toEqual({
      provider: 'beta',
      model: 'flash-lite',
      maxTokens: 2_048,
    })

    expect(resolveTierAgentOptions(flagshipParent, 'standard', tierRoutes)).toEqual({
      provider: 'alpha',
      model: 'balanced',
      reasoningEffort: 'medium',
      maxTokens: 16_384,
    })

    expect(resolveTierAgentOptions(flagshipParent, 'heavy', tierRoutes)).toEqual({
      provider: 'gamma',
      model: 'opus-pro',
      reasoningEffort: 'max',
      maxTokens: 65_536,
    })

    // When supportedEfforts are known on a route-changed tierRoutes entry without effort,
    // light/standard still apply clamped tier defaults instead of inheriting model default high.
    expect(resolveTierAgentOptions(flagshipParent, 'light', tierRoutes, ['off', 'high'])).toEqual({
      provider: 'beta',
      model: 'flash-lite',
      reasoningEffort: 'off',
      maxTokens: 2_048,
    })
    expect(resolveTierAgentOptions(flagshipParent, 'light', tierRoutes, [])).toEqual({
      provider: 'beta',
      model: 'flash-lite',
      maxTokens: 2_048,
    })
  })

  it('clamps synthesized tier efforts against DeepSeek and Qwen supportedEfforts without upward escalation', () => {
    const deepseekEfforts = ['off', 'low', 'high', 'xhigh', 'max']
    const qwenEfforts = ['off', 'high']

    // parentEffort === undefined on DeepSeek: light -> low, standard -> low (medium clamped down), heavy -> undefined
    expect(resolveTierAgentOptions({ provider: 'deepseek-official', model: 'deepseek-chat' }, 'light', undefined, deepseekEfforts).reasoningEffort)
      .toBe('low')
    expect(resolveTierAgentOptions({ provider: 'deepseek-official', model: 'deepseek-chat' }, 'standard', undefined, deepseekEfforts).reasoningEffort)
      .toBe('low')
    expect(resolveTierAgentOptions({ provider: 'deepseek-official', model: 'deepseek-chat' }, 'heavy', undefined, deepseekEfforts).reasoningEffort)
      .toBeUndefined()

    // parentEffort === 'high' on DeepSeek: standard downgrades high -> medium -> clamps to low
    expect(resolveTierAgentOptions({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: ReasoningEffortId('high'),
    }, 'standard', undefined, deepseekEfforts).reasoningEffort).toBe('low')

    // parentEffort === undefined on Qwen: light -> off, standard -> off, heavy -> undefined
    expect(resolveTierAgentOptions({ provider: 'aliyun-bailian', model: 'qwen-plus' }, 'light', undefined, qwenEfforts).reasoningEffort)
      .toBe('off')
    expect(resolveTierAgentOptions({ provider: 'aliyun-bailian', model: 'qwen-plus' }, 'standard', undefined, qwenEfforts).reasoningEffort)
      .toBe('off')
    expect(resolveTierAgentOptions({ provider: 'aliyun-bailian', model: 'qwen-plus' }, 'heavy', undefined, qwenEfforts).reasoningEffort)
      .toBeUndefined()
  })
})

describe('clampReasoningEffort', () => {
  it('selects the exact match or closest supported effort <= target without escalating upward', () => {
    const deepseek = ['off', 'low', 'high', 'xhigh', 'max']
    expect(clampReasoningEffort('low', deepseek)).toBe('low')
    expect(clampReasoningEffort('medium', deepseek)).toBe('low')
    expect(clampReasoningEffort('minimal', deepseek)).toBe('off')
    expect(clampReasoningEffort('high', deepseek)).toBe('high')
    expect(clampReasoningEffort('xhigh', deepseek)).toBe('xhigh')
    expect(clampReasoningEffort('max', deepseek)).toBe('max')

    const qwen = ['off', 'high']
    expect(clampReasoningEffort('low', qwen)).toBe('off')
    expect(clampReasoningEffort('medium', qwen)).toBe('off')
    expect(clampReasoningEffort('minimal', qwen)).toBe('off')
    expect(clampReasoningEffort('off', qwen)).toBe('off')
    expect(clampReasoningEffort('high', qwen)).toBe('high')
    expect(clampReasoningEffort('xhigh', qwen)).toBe('high')
  })

  it('handles missing off, high-only, unordered, descriptor objects, empty, and custom efforts', () => {
    expect(clampReasoningEffort('medium', ['low', 'high'])).toBe('low')
    expect(clampReasoningEffort('off', ['low', 'high'])).toBe('low')
    expect(clampReasoningEffort('low', ['high', 'xhigh'])).toBe('high')
    expect(clampReasoningEffort('medium', ['high', 'off', 'low'])).toBe('low')
    expect(clampReasoningEffort('medium', [
      { id: ReasoningEffortId('off') },
      { id: ReasoningEffortId('low') },
      { id: ReasoningEffortId('high') },
    ])).toBe('low')
    expect(clampReasoningEffort('low', [])).toBeUndefined()
    expect(clampReasoningEffort('custom-tier', ['off', 'low', 'high'])).toBeUndefined()
    expect(clampReasoningEffort('custom-tier', ['off', 'custom-tier'])).toBe('custom-tier')
  })
})

describe('resolveChildAgentOptions with cost tiers', () => {
  const tierRoutes: SubagentTierRoutes = {
    light: { provider: 'fast', model: 'mini', reasoningEffort: ReasoningEffortId('low'), maxTokens: 2_048 },
  }

  it('keeps legacy inheritance when tier is omitted and applies tier defaults when provided', () => {
    const parent = parentAgent({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 16_384,
    })

    expect(resolveChildAgentOptions(parent, undefined, 1)).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'high',
      maxTokens: 16_384,
      subagentDepth: 1,
    })

    expect(resolveChildAgentOptions(parent, undefined, 1, 'light', tierRoutes)).toEqual({
      provider: 'fast',
      model: 'mini',
      reasoningEffort: 'low',
      maxTokens: 2_048,
      subagentDepth: 1,
    })
  })

  it('gives explicit caller overrides precedence over tier defaults and clears stale effort on route change', () => {
    const parent = parentAgent({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: ReasoningEffortId('high'),
    })

    // Explicit provider + model + effort all override tierRoutes.light.
    expect(resolveChildAgentOptions(parent, {
      provider: 'custom',
      model: 'custom-model',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 9_999,
    }, 2, 'light', tierRoutes)).toEqual({
      provider: 'custom',
      model: 'custom-model',
      reasoningEffort: 'high',
      maxTokens: 9_999,
      subagentDepth: 2,
    })

    // Explicit route change without effort clears tierRoutes.light's effort.
    expect(resolveChildAgentOptions(parent, {
      provider: 'custom',
      model: 'custom-model',
    }, 2, 'light', tierRoutes)).toEqual({
      provider: 'custom',
      model: 'custom-model',
      maxTokens: 2_048,
      subagentDepth: 2,
    })

    // Explicit effort-only override wins over light tier's low effort.
    expect(resolveChildAgentOptions(parent, {
      reasoningEffort: ReasoningEffortId('high'),
    }, 1, 'light')).toEqual({
      provider: 'alpha',
      model: 'flagship',
      reasoningEffort: 'high',
      maxTokens: DEFAULT_LIGHT_TIER_MAX_TOKENS,
      subagentDepth: 1,
    })
  })
})

describe('boundSubagentResultText and parent settlement handoff', () => {
  it('passes short and exact-limit replies through untouched', () => {
    expect(boundSubagentResultText('')).toBe('')
    expect(boundSubagentResultText('concise finding')).toBe('concise finding')
    const exactDefault = 'a'.repeat(DEFAULT_SUBAGENT_RESULT_MAX_CHARS)
    expect(boundSubagentResultText(exactDefault)).toBe(exactDefault)
    const exactCustom = 'b'.repeat(250)
    expect(boundSubagentResultText(exactCustom, 250)).toBe(exactCustom)
  })

  it('head+tail trims oversized 100 KB dumps with an explicit omitted-char marker', () => {
    const header = 'CONCLUSION: Root cause isolated in auth token refresh.\n'
    const middle = 'LOG_LINE_NOISE '.repeat(7_000)
    const footer = '\nFINAL_SUMMARY: 3 files updated, 42/42 tests passed.'
    const oversized = `${header}${middle}${footer}`
    expect(oversized.length).toBeGreaterThan(100_000)

    const bounded = boundSubagentResultText(oversized)
    expect(bounded.length).toBeLessThanOrEqual(DEFAULT_SUBAGENT_RESULT_MAX_CHARS)
    expect(bounded.startsWith(header)).toBe(true)
    expect(bounded.endsWith(footer)).toBe(true)

    const match = /\n\n\[\.\.\. (\d+) chars omitted \.\.\.\]\n\n/.exec(bounded)
    expect(match).not.toBeNull()
    const omitted = Number(match![1])
    const keptChars = bounded.length - match![0].length
    expect(keptChars + omitted).toBe(oversized.length)
  })

  it('never splits UTF-16 surrogate pairs at head, tail, or tiny limits', () => {
    const emojis = '😀'.repeat(60) // 120 UTF-16 code units, pairs at even indices
    const cjkExtB = '𠀀'.repeat(60) // 120 UTF-16 code units

    for (const sample of [emojis, cjkExtB, `A${emojis}Z`]) {
      for (const limit of [0, 1, 2, 3, 4, 5, 11, 25, 35, 59, 60, 61, 75, 119]) {
        const bounded = boundSubagentResultText(sample, limit)
        expect(bounded.length).toBeLessThanOrEqual(limit)
        expect(hasLoneSurrogate(bounded)).toBe(false)
        expect(Buffer.from(bounded, 'utf8').toString('utf8')).toBe(bounded)
      }
    }
  })

  it('handles tiny limits and rejects invalid maxChars', () => {
    expect(boundSubagentResultText('abcdef', 0)).toBe('')
    expect(boundSubagentResultText('abcdef', 1)).toBe('…')
    expect(boundSubagentResultText('abcdef', 4)).toBe('abc…')
    // Available = 1 char after worstMarker -> headBudget = 1, tailBudget = 0.
    const sample = 'x'.repeat(100)
    const markerLen = '\n\n[... 100 chars omitted ...]\n\n'.length
    const tinyMarkerFit = boundSubagentResultText(sample, markerLen + 1)
    expect(tinyMarkerFit.length).toBeLessThanOrEqual(markerLen + 1)
    expect(tinyMarkerFit).toContain('chars omitted')

    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => boundSubagentResultText('abc', invalid)).toThrow(RangeError)
      expect(() => boundSubagentResultBlocks([{ type: 'text', text: 'abc' }], invalid)).toThrow(RangeError)
    }
  })

  it('bounds oversized single and multi-block child output in createSettlementMessage without altering short replies', () => {
    const childId = SessionId('handoff-child')
    const reasoning: ContentBlock = { type: 'reasoning', text: 'hidden thinking' }
    const toolCall: ContentBlock = { type: 'tool-call', id: ToolCallId('tc-1'), name: 'read', arguments: '{}' }

    // Short multi-block output stays untouched.
    const first: ContentBlock = { type: 'text', text: 'part 1\n' }
    const second: ContentBlock = { type: 'text', text: 'part 2' }
    const shortMsg = createSettlementMessage(childId, {
      stopReason: 'completed',
      output: [reasoning, first, toolCall, second],
    })
    expect(shortMsg.content.slice(2)).toEqual([first, second])

    // Oversized multi-block dump is combined and bounded cleanly.
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'START_MARKER\n' },
      ...Array.from({ length: 10 }, () => ({ type: 'text' as const, text: 'raw log chunk '.repeat(300) })),
      { type: 'text', text: '\nEND_MARKER' },
    ]
    const boundedMsg = createSettlementMessage(childId, { stopReason: 'completed', output: blocks })
    const closingBlocks = boundedMsg.content.slice(2)
    expect(closingBlocks).toHaveLength(1)
    const textBlock = closingBlocks[0]
    expect(textBlock?.type).toBe('text')
    if (textBlock?.type !== 'text') throw new Error('expected text block')
    expect(textBlock.text.length).toBeLessThanOrEqual(DEFAULT_SUBAGENT_RESULT_MAX_CHARS)
    expect(textBlock.text.startsWith('START_MARKER\n')).toBe(true)
    expect(textBlock.text.endsWith('\nEND_MARKER')).toBe(true)
    expect(textBlock.text).toContain('chars omitted')

    // Zero cap drops closing text cleanly.
    const zeroMsg = createSettlementMessage(childId, {
      stopReason: 'completed',
      output: [{ type: 'text', text: 'nonempty' }],
    }, true, 0)
    expect(zeroMsg.content).toContainEqual({ type: 'text', text: 'It left no closing message.' })
  })
})
