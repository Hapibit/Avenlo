import { describe, expect, it } from 'vitest'
import {
  computeBeliefConfidence,
  computeBeliefRecallMultiplier,
  createInitialBeliefState,
  updateBeliefState,
} from '../src/belief-engine.ts'
import { parseBeliefState } from '../src/durable.ts'

describe('Hindsight 4th-network 0-LLM Bayesian evolving belief engine', () => {
  it('starts neutral/calibrated, rises on verified support, and refines via counterexample condition_split', () => {
    const neutral = computeBeliefConfidence(0, 0)
    expect(neutral).toBe(0.5)

    const tentative = createInitialBeliefState({ trustTier: 'T2_CONSOLIDATED', kind: 'pitfall' })
    expect(tentative.confidence).toBe(0.6)
    expect(computeBeliefRecallMultiplier(undefined)).toBe(1)

    const reinforced = updateBeliefState(
      updateBeliefState(tentative, 'support', { weight: 1.5 }),
      'support',
      { weight: 1.5 },
    )
    expect(reinforced.confidence).toBeGreaterThan(0.74)
    expect(computeBeliefRecallMultiplier(reinforced)).toBeGreaterThan(1.1)

    const conditioned = updateBeliefState(reinforced, 'condition_split', {
      condition: 'applies only to TypeScript monorepos, not Rust crates',
    })
    expect(conditioned.conditions).toEqual(['applies only to TypeScript monorepos, not Rust crates'])

    // Repeated refutations drop confidence below reverify threshold and reduce recall weight.
    let refuted = tentative
    for (let i = 0; i < 6; i += 1) {
      refuted = updateBeliefState(refuted, 'refute', { weight: 1.5 })
    }
    expect(refuted.confidence).toBeLessThan(0.28)
    expect(refuted.refutingEvidence).toBeGreaterThanOrEqual(3)
    expect(computeBeliefRecallMultiplier(refuted)).toBeLessThan(0.8)

    // Strict schema round-trip validation via parseBeliefState.
    expect(parseBeliefState(conditioned)).toEqual(conditioned)
    expect(() => parseBeliefState({ confidence: 1.5, supportingEvidence: 1, refutingEvidence: 0 })).toThrow()
  })

  it('rejects secrets inside counterexample belief conditions', () => {
    const next = updateBeliefState(undefined, 'condition_split', {
      condition: 'only when token is sk-1234567890abcdef1234567890abcdef',
    })
    expect(next.conditions).toBeUndefined()
  })
})
