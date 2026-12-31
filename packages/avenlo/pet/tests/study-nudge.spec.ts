import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AttentionArbiter, type ProactiveDeliveryChannel } from '../../companion/src/attention-arbiter.ts'
import { createPetProactiveDeliveryBridge } from '../src/proactive-delivery-bridge.ts'
import {
  buildStudyReviewNudge,
  dispatchStudyReviewNudge,
  type StudyNudgeCandidate,
} from '../src/study-nudge.ts'

describe('pet study-nudge (desktop-pet micro-review bubble)', () => {
  it('builds a gentle <= 80-char Chinese bubble with deterministic per-day eventKey and secret scrubbing', () => {
    const morningMs = Date.UTC(2026, 6, 10, 2, 15, 0)
    const eveningMs = Date.UTC(2026, 6, 10, 22, 45, 0)
    const nextDayMs = Date.UTC(2026, 6, 11, 0, 5, 0)

    const candidate: StudyNudgeCandidate = {
      id: 'study-bayes-01',
      topic: '贝叶斯定理',
      urgency: 0.85,
    }
    const first = buildStudyReviewNudge(candidate, morningMs)
    const second = buildStudyReviewNudge(candidate, eveningMs)
    const nextDay = buildStudyReviewNudge(candidate, nextDayMs)

    expect(first.text).toBe('有空顺手复测一下「贝叶斯定理」吗？30 秒就能巩固住~')
    expect(first.text.length).toBeLessThanOrEqual(80)
    expect(first.category).toBe('study-review')
    expect(first.eventKey).toBe('study-review:2026-07-10:study-bayes-01')
    expect(second.eventKey).toBe(first.eventKey)
    expect(nextDay.eventKey).toBe('study-review:2026-07-11:study-bayes-01')

    const secretAndLong = buildStudyReviewNudge({
      id: 'study-secret',
      topic: `OAuth2 刷新 ghp_abcdefghijklmnopqrstuvwxyz123456 ${'非常长的主题名称测试截断逻辑'.repeat(4)}`,
      urgency: 0.7,
    }, morningMs)
    expect(secretAndLong.text.length).toBeLessThanOrEqual(80)
    expect(secretAndLong.text).not.toContain('ghp_')
    expect(secretAndLong.text).toContain('OAuth2')

    const nestedSecretJson = buildStudyReviewNudge({
      id: 'study-nested-json',
      topic: '{"a":{"b":1},"password":"myPassword123"}',
      urgency: 0.8,
    }, morningMs)
    expect(nestedSecretJson.text).not.toContain('myPassword123')
    expect(nestedSecretJson.text).not.toContain('password')
    expect(nestedSecretJson.text).toBe('有空顺手复测一下最近的知识点吗？30 秒就能巩固住~')
  })

  it('immediately suppresses without touching bridge when enabled === false (P5 opt-out)', async () => {
    const deliverSpy = vi.fn()
    const mockBridge = {
      deliver: deliverSpy,
      attachArbiter: () => () => {},
      hasMountedArbiter: () => true,
      hasRemoteDeliveryChannel: () => false,
      dispose: () => {},
    }
    const nowMs = Date.UTC(2026, 6, 10, 8, 0, 0)
    const result = await dispatchStudyReviewNudge(mockBridge, {
      candidate: { id: 'item-1', topic: '红黑树旋转', urgency: 0.9 },
      sessionId: SessionId('s-opt-out'),
      enabled: false,
      nowMs,
    })

    expect(result).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'study-review:2026-07-10:item-1',
      viaArbiter: false,
      reason: 'study_nudge_disabled',
    })
    expect(deliverSpy).not.toHaveBeenCalled()
  })

  it('routes through PetProactiveDeliveryBridge enforcing L0 coding flow, voice-call shields, AFK QQ routing, and dedup', async () => {
    let now = Date.UTC(2026, 6, 12, 9, 0, 0)
    const arbiter = new AttentionArbiter({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 80,
    })
    const claimed = new Set<string>()
    const qqSent: Array<{ readonly eventKey: string; readonly category: string; readonly text: string }> = []
    const qqChannel: ProactiveDeliveryChannel = {
      id: 'avenlo-qq',
      async routeAndDeliver(req) {
        if (claimed.has(req.eventKey)) {
          return {
            delivered: false,
            surface: 'suppressed',
            eventKey: req.eventKey,
            reason: 'already_delivered_on_sibling_surface',
          }
        }
        if (req.focusState === 'L3_DEEP_IDLE' && req.afkMinutes >= 30) {
          claimed.add(req.eventKey)
          qqSent.push({ eventKey: req.eventKey, category: req.category, text: req.text })
          return { delivered: true, surface: 'qq_owner_dm', eventKey: req.eventKey }
        }
        claimed.add(req.eventKey)
        return { delivered: false, surface: 'desktop_pet', eventKey: req.eventKey, reason: 'routed_to_desktop_pet' }
      },
      confirmDesktopDelivery(eventKey, delivered) {
        if (!delivered) claimed.delete(eventKey)
      },
    }
    const unregisterQq = arbiter.registerProactiveDeliveryChannel(qqChannel)
    const bubbles: Array<{ readonly sessionId: SessionId | null; readonly text: string }> = []
    const bridge = createPetProactiveDeliveryBridge({
      resolveArbiter: () => arbiter,
      pushDesktopBubble: (sessionId, text) => {
        bubbles.push({ sessionId, text })
        return true
      },
      now: () => now,
    })

    try {
      // 1. L0 coding flow -> 100% suppressed by AttentionArbiter
      arbiter.updateFocusSignal({ desktopCategory: 'coding', continuousMinutes: 25, idleMs: 0, nowMs: now })
      const flowBlocked = await dispatchStudyReviewNudge(bridge, {
        candidate: { id: 'c-flow', topic: '事务隔离级别', urgency: 0.9 },
        sessionId: SessionId('s-study'),
        nowMs: now,
      })
      expect(flowBlocked).toMatchObject({
        delivered: false,
        surface: 'suppressed',
        viaArbiter: true,
        reason: 'l0_coding_flow',
      })
      expect(bubbles).toHaveLength(0)

      // 2. Active voice call -> suppressed even at desk
      now += 60_000
      arbiter.updateFocusSignal({ desktopCategory: 'browser', idleMs: 0, lastChatActivityAt: now - 5_000, nowMs: now })
      const callBlocked = await dispatchStudyReviewNudge(bridge, {
        candidate: { id: 'c-call', topic: '事务隔离级别', urgency: 0.9 },
        sessionId: SessionId('s-study'),
        hasActiveVoiceCall: true,
        nowMs: now,
      })
      expect(callBlocked).toMatchObject({
        delivered: false,
        surface: 'suppressed',
        viaArbiter: true,
        reason: 'dnd_or_call',
      })
      expect(bubbles).toHaveLength(0)

      // 3. At desk & idle voice -> delivers gentle desktop pet bubble once, deduplicates same-day repeat
      const delivered = await dispatchStudyReviewNudge(bridge, {
        candidate: { id: 'c-desk', topic: '事务隔离级别', urgency: 0.9 },
        sessionId: SessionId('s-study'),
        nowMs: now,
      })
      expect(delivered).toEqual({
        delivered: true,
        surface: 'desktop_pet',
        eventKey: 'study-review:2026-07-12:c-desk',
        viaArbiter: true,
      })
      expect(bubbles).toEqual([{
        sessionId: SessionId('s-study'),
        text: '有空顺手复测一下「事务隔离级别」吗？30 秒就能巩固住~',
      }])

      const duplicate = await dispatchStudyReviewNudge(bridge, {
        candidate: { id: 'c-desk', topic: '事务隔离级别', urgency: 0.9 },
        sessionId: SessionId('s-study'),
        nowMs: now + 30_000,
      })
      expect(duplicate).toMatchObject({
        delivered: false,
        surface: 'suppressed',
        reason: 'already_delivered_on_sibling_surface',
      })
      expect(bubbles).toHaveLength(1)

      // 4. Absent arbiter still respects active voice call suppression
      const noArbiterBubbles: string[] = []
      const noArbiterBridge = createPetProactiveDeliveryBridge({
        resolveArbiter: () => undefined,
        pushDesktopBubble: (_sid, text) => { noArbiterBubbles.push(text); return true },
        now: () => now,
      })
      const noArbiterCallBlocked = await dispatchStudyReviewNudge(noArbiterBridge, {
        candidate: { id: 'c-no-arb', topic: '梯度下降', urgency: 0.7 },
        sessionId: null,
        hasActiveVoiceCall: true,
        nowMs: now,
      })
      expect(noArbiterCallBlocked).toMatchObject({
        delivered: false,
        surface: 'suppressed',
        viaArbiter: false,
        reason: 'active_voice_call',
      })
      expect(noArbiterBubbles).toHaveLength(0)
      noArbiterBridge.dispose()

      // 5. AFK (L3_DEEP_IDLE, 35m) -> routes cleanly to qq_owner_dm with zero extra desktop bubble
      now += 35 * 60_000
      arbiter.updateFocusSignal({ desktopCategory: 'idle', continuousMinutes: 35, idleMs: 35 * 60_000, lastChatActivityAt: 0, nowMs: now })
      const afkRes = await dispatchStudyReviewNudge(bridge, {
        candidate: { id: 'c-afk', topic: '梯度下降', urgency: 0.8 },
        sessionId: SessionId('s-study'),
        afkDurationMs: 35 * 60_000,
        nowMs: now,
      })
      expect(afkRes).toEqual({
        delivered: true,
        surface: 'qq_owner_dm',
        eventKey: 'study-review:2026-07-12:c-afk',
        viaArbiter: true,
      })
      expect(qqSent).toHaveLength(1)
      expect(qqSent[0]?.category).toBe('study-review')
      expect(bubbles).toHaveLength(1)
    } finally {
      bridge.dispose()
      unregisterQq()
      arbiter.dispose()
    }
  })
})
