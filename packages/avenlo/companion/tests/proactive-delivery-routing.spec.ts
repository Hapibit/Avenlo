import { describe, expect, it } from 'vitest'
import { AttentionArbiter, type ProactiveDeliveryChannel } from '../src/attention-arbiter.ts'

describe('AttentionArbiter cross-surface proactive delivery routing & lease dedup', () => {
  it('routes away-from-desk nudges to qq_owner_dm without invoking desktopDeliver and suppresses duplicate eventKeys', async () => {
    let clock = Date.UTC(2026, 4, 1, 14, 0, 0)
    const arbiter = new AttentionArbiter({ now: () => clock, readProactivity: () => 80 })
    arbiter.updateFocusSignal({
      desktopCategory: 'idle',
      desktopPaused: false,
      continuousMinutes: 35,
      idleMs: 35 * 60_000,
      nowMs: clock,
    })
    expect(arbiter.getFocusLevel(clock)).toBe('L3_DEEP_IDLE')
    expect(arbiter.afkDurationMs(clock)).toBe(35 * 60_000)

    const claimedLeases = new Set<string>()
    const qqSent: string[] = []
    const desktopSent: string[] = []

    const qqChannel: ProactiveDeliveryChannel = {
      id: 'avenlo-qq',
      async routeAndDeliver(input) {
        if (claimedLeases.has(input.eventKey)) {
          return { delivered: false, surface: 'suppressed', eventKey: input.eventKey, reason: 'already_delivered_on_sibling_surface' }
        }
        claimedLeases.add(input.eventKey)
        if (input.focusState === 'L3_DEEP_IDLE' && input.afkMinutes >= 5) {
          qqSent.push(`${input.eventKey}:${input.text}`)
          return { delivered: true, surface: 'qq_owner_dm', eventKey: input.eventKey }
        }
        return { delivered: false, surface: 'desktop_pet', eventKey: input.eventKey, reason: 'routed_to_desktop_pet' }
      },
      confirmDesktopDelivery(eventKey, delivered) {
        if (!delivered) claimedLeases.delete(eventKey)
      },
    }

    const unregister = arbiter.registerProactiveDeliveryChannel(qqChannel)

    // 1. Away from desk -> delivered to Owner QQ DM, desktopDeliver NOT called
    const awayRes = await arbiter.dispatchProactiveDelivery(
      { eventKey: 'nudge-away-1', category: 'checkin', text: '离桌很久啦，记得休息', nowMs: clock },
      (req) => {
        desktopSent.push(req.eventKey)
        return true
      },
    )
    expect(awayRes).toEqual({ delivered: true, surface: 'qq_owner_dm', eventKey: 'nudge-away-1' })
    expect(qqSent).toEqual(['nudge-away-1:离桌很久啦，记得休息'])
    expect(desktopSent).toEqual([])
    expect(arbiter.ambientDailyCount(clock)).toBe(1)

    // 2. Duplicate eventKey suppressed cleanly across both surfaces
    const dupRes = await arbiter.dispatchProactiveDelivery(
      { eventKey: 'nudge-away-1', category: 'checkin', text: '重复提醒', nowMs: clock + 1_000 },
      (req) => {
        desktopSent.push(req.eventKey)
        return true
      },
    )
    expect(dupRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'nudge-away-1',
      reason: 'already_delivered_on_sibling_surface',
    })
    expect(desktopSent).toEqual([])

    // 3. Back at desk (L1_ACTIVE_CHAT) -> routes to desktop_pet, NOT QQ
    clock += 20 * 60_000
    arbiter.updateFocusSignal({
      desktopCategory: 'browser',
      continuousMinutes: 0,
      idleMs: 0,
      activeChatTurn: false,
      lastChatActivityAt: clock - 10_000,
      nowMs: clock,
    })
    expect(arbiter.getFocusLevel(clock)).toBe('L1_ACTIVE_CHAT')
    expect(arbiter.afkDurationMs(clock)).toBe(0)

    const deskRes = await arbiter.dispatchProactiveDelivery(
      { eventKey: 'nudge-desk-1', category: 'checkin', text: '回到电脑前啦', nowMs: clock },
      (req) => {
        desktopSent.push(req.eventKey)
        return true
      },
    )
    expect(deskRes).toEqual({ delivered: true, surface: 'desktop_pet', eventKey: 'nudge-desk-1' })
    expect(desktopSent).toEqual(['nudge-desk-1'])
    expect(qqSent).toHaveLength(1)

    // 4. L0_CODING_FLOW suppresses unconditionally before invoking either surface
    arbiter.updateFocusSignal({ desktopCategory: 'coding', lastChatActivityAt: 0, nowMs: clock + 100_000 })
    const flowRes = await arbiter.dispatchProactiveDelivery(
      { eventKey: 'nudge-flow-1', category: 'checkin', text: '写代码别打扰', nowMs: clock + 100_000 },
      (req) => {
        desktopSent.push(req.eventKey)
        return true
      },
    )
    expect(flowRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'nudge-flow-1',
      reason: 'l0_coding_flow',
    })

    // 5. Unregistering channel cleanly falls back to desktopDeliver
    unregister()
    arbiter.updateFocusSignal({ desktopCategory: 'browser', lastChatActivityAt: clock + 100_000, nowMs: clock + 100_000 })
    const fallbackDesk = await arbiter.dispatchProactiveDelivery(
      { eventKey: 'nudge-desk-2', category: 'checkin', text: '单端桌宠', nowMs: clock + 100_000 },
      (req) => {
        desktopSent.push(req.eventKey)
        return true
      },
    )
    expect(fallbackDesk).toEqual({ delivered: true, surface: 'desktop_pet', eventKey: 'nudge-desk-2' })
    arbiter.dispose()
  })
})
