import { describe, expect, it } from 'vitest'
import { AttentionGate } from '../src/attention-arbiter.ts'
import {
  evaluateBoundaryDelivery,
  replanAmbientQueue,
  type ReplannableAmbientCandidate,
} from '../src/attention-gate-replanner.ts'

describe('attention-gate-replanner (workflow-boundary & silent withdrawal)', () => {
  it('silently withdraws ambient nudges whose contextFingerprint drifted from liveContext', () => {
    const staleCandidate: ReplannableAmbientCandidate = {
      id: 'amb-1',
      category: 'file-hint',
      text: '这个报错文件好像还没保存哦',
      contextFingerprint: 'app:vscode|repo:avenlo',
      requireWorkflowBoundary: true,
    }
    const matchingCandidate: ReplannableAmbientCandidate = {
      id: 'amb-2',
      category: 'stretch',
      text: '已经连续看屏幕一小时啦，眨眨眼吧',
      contextFingerprint: 'app:browser|tab:docs',
      requireWorkflowBoundary: false,
    }
    const contextAgnosticCandidate: ReplannableAmbientCandidate = {
      id: 'amb-3',
      category: 'hydration',
      text: '记得喝口温水',
    }

    const single = evaluateBoundaryDelivery(staleCandidate, {
      fingerprint: 'app:browser|tab:docs',
      inDeepFlow: false,
      atWorkflowBoundary: true,
    })
    expect(single.action).toBe('withdraw')
    expect(single.reason).toBe('context-shifted')

    const plan = replanAmbientQueue(
      [staleCandidate, matchingCandidate, contextAgnosticCandidate],
      {
        fingerprint: 'app:browser|tab:docs',
        inDeepFlow: false,
        atWorkflowBoundary: false,
      },
    )

    expect(plan.withdrawnIds).toEqual(['amb-1'])
    expect(plan.withdrawn).toEqual([staleCandidate])
    expect(plan.deliver.map(item => item.id)).toEqual(['amb-2', 'amb-3'])
    expect(plan.held).toEqual([])
  })

  it('protects deep flow by holding boundary-gated nudges and routing non-gated nudges to peripheral-glow', () => {
    const gatedNudge: ReplannableAmbientCandidate = {
      id: 'amb-gated',
      category: 'summary',
      text: '刚才那段重构很顺，要不要顺便记一条笔记？',
      contextFingerprint: 'editor:ts',
      requireWorkflowBoundary: true,
      presentationMode: 'bubble',
    }
    const softNudge: ReplannableAmbientCandidate = {
      id: 'amb-soft',
      category: 'posture',
      text: '肩膀稍微放松一下',
      contextFingerprint: 'editor:ts',
      requireWorkflowBoundary: false,
      presentationMode: 'bubble',
    }
    const explicitGlowNudge: ReplannableAmbientCandidate = {
      id: 'amb-glow',
      category: 'warmth',
      text: '我就在旁边安静陪着你',
      presentationMode: 'peripheral-glow',
    }

    const midFlow = replanAmbientQueue([gatedNudge, softNudge, explicitGlowNudge], {
      fingerprint: 'editor:ts',
      inDeepFlow: true,
      atWorkflowBoundary: false,
    })

    expect(midFlow.held.map(item => item.id)).toEqual(['amb-gated'])
    expect(midFlow.deliver.map(item => item.id)).toEqual(['amb-soft', 'amb-glow'])
    expect(midFlow.withdrawnIds).toEqual([])
    expect(midFlow.peripheralGlowIds).toEqual(['amb-gated', 'amb-soft', 'amb-glow'])
    expect(midFlow.decisions.map(d => ({
      id: d.candidate.id,
      action: d.action,
      reason: d.reason,
      mode: d.resolvedPresentation,
      glow: d.peripheralGlowHint,
    }))).toEqual([
      {
        id: 'amb-gated',
        action: 'hold',
        reason: 'deep-flow-protected',
        mode: 'peripheral-glow',
        glow: true,
      },
      {
        id: 'amb-soft',
        action: 'deliver',
        reason: 'ready',
        mode: 'peripheral-glow',
        glow: true,
      },
      {
        id: 'amb-glow',
        action: 'deliver',
        reason: 'ready',
        mode: 'peripheral-glow',
        glow: true,
      },
    ])
  })

  it('drains boundary-gated candidates immediately on explicit workflow boundary transition', () => {
    const gatedBubble: ReplannableAmbientCandidate = {
      id: 'amb-boundary',
      category: 'review',
      text: '测试跑通啦，休息一下还是继续下一项？',
      contextFingerprint: 'editor:ts',
      requireWorkflowBoundary: true,
      presentationMode: 'bubble',
    }
    const gatedGlow: ReplannableAmbientCandidate = {
      id: 'amb-glow-boundary',
      category: 'checkin',
      text: '需要我帮忙整理这轮笔记吗？',
      requireWorkflowBoundary: true,
      presentationMode: 'peripheral-glow',
    }

    // Outside deep flow without boundary transition, boundary-gated candidates still wait
    const noBoundary = replanAmbientQueue([gatedBubble, gatedGlow], {
      fingerprint: 'editor:ts',
      inDeepFlow: false,
      atWorkflowBoundary: false,
    })
    expect(noBoundary.held.map(item => item.id)).toEqual(['amb-boundary', 'amb-glow-boundary'])
    expect(noBoundary.deliver).toEqual([])
    expect(noBoundary.decisions[0]?.reason).toBe('awaiting-boundary')

    // Explicit workflow boundary transition drains immediately while preserving presentationMode
    const atBoundary = replanAmbientQueue([gatedBubble, gatedGlow], {
      fingerprint: 'editor:ts',
      inDeepFlow: true,
      atWorkflowBoundary: true,
    })
    expect(atBoundary.deliver.map(item => item.id)).toEqual(['amb-boundary', 'amb-glow-boundary'])
    expect(atBoundary.held).toEqual([])
    expect(atBoundary.peripheralGlowIds).toEqual(['amb-glow-boundary'])
    expect(atBoundary.decisions.map(d => d.reason)).toEqual(['boundary-transition', 'boundary-transition'])
    expect(atBoundary.decisions[0]?.resolvedPresentation).toBe('bubble')
    expect(atBoundary.decisions[1]?.resolvedPresentation).toBe('peripheral-glow')
  })

  it('silently withdraws expired candidates based on nowMs', () => {
    const expired: ReplannableAmbientCandidate = {
      id: 'amb-old',
      category: 'diary',
      text: '过期提醒',
      expiresAt: 10_000,
    }
    const fresh: ReplannableAmbientCandidate = {
      id: 'amb-fresh',
      category: 'diary',
      text: '有效提醒',
      expiresAt: 20_000,
    }

    const plan = replanAmbientQueue([expired, fresh], { nowMs: 10_000 })
    expect(plan.withdrawnIds).toEqual(['amb-old'])
    expect(plan.decisions[0]?.reason).toBe('expired')
    expect(plan.deliver.map(item => item.id)).toEqual(['amb-fresh'])
  })

  it('integrates replanAmbient into AttentionGate without breaking legacy enqueueAmbient/drainAmbient', () => {
    let clock = Date.UTC(2026, 5, 1, 10, 0, 0)
    const gate = new AttentionGate({ now: () => clock, defaultCandidateTtlMs: 300_000 })

    // Legacy candidate without replanner fields behaves identically
    const legacy = gate.enqueueAmbient({ category: 'water', text: '喝水时间' })
    expect('contextFingerprint' in legacy).toBe(false)
    expect('requireWorkflowBoundary' in legacy).toBe(false)
    expect('presentationMode' in legacy).toBe(false)

    // Enqueue a boundary-gated nudge bound to coding context & a stale-context nudge
    const codingNudge = gate.enqueueAmbient({
      category: 'stretch',
      dedupeKey: 'stretch-coding',
      text: '刚刚写完这段，伸个懒腰吧',
      contextFingerprint: 'app:ide|task:refactor',
      requireWorkflowBoundary: true,
      presentationMode: 'bubble',
    })
    const switchedAppNudge = gate.enqueueAmbient({
      category: 'browser-tip',
      dedupeKey: 'browser-tip',
      text: '这个网页可以加入知识库哦',
      contextFingerprint: 'app:browser|task:reading',
      requireWorkflowBoundary: true,
    })

    // Step 1: Mid-flow in IDE -> legacy delivers as peripheral glow, switched-app is silently withdrawn,
    // and codingNudge remains held in the gate pool.
    const step1 = gate.replanAmbient({
      fingerprint: 'app:ide|task:refactor',
      inDeepFlow: true,
      atWorkflowBoundary: false,
      nowMs: clock,
    })
    expect(step1.deliver.map(item => item.id)).toEqual([legacy.id])
    expect(step1.withdrawnIds).toEqual([switchedAppNudge.id])
    expect(step1.held.map(item => item.id)).toEqual([codingNudge.id])
    expect(step1.peripheralGlowIds).toContain(legacy.id)
    expect(step1.peripheralGlowIds).toContain(codingNudge.id)

    // Step 2: 1 minute later at workflow boundary in same IDE task -> held codingNudge drains cleanly
    clock += 60_000
    const step2 = gate.replanAmbient({
      fingerprint: 'app:ide|task:refactor',
      inDeepFlow: false,
      atWorkflowBoundary: true,
      nowMs: clock,
    })
    expect(step2.deliver.map(item => item.id)).toEqual([codingNudge.id])
    expect(step2.held).toEqual([])
    expect(step2.withdrawnIds).toEqual([])

    // Queue is now empty
    expect(gate.drainAmbient(clock)).toEqual([])
  })
})
