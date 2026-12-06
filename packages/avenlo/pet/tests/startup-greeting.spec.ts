import { expect, it } from 'vitest'
import { buildStartupGreeting, initialState, parseState, startupGreetingSettings } from '../src/state.ts'
import { resolveLimits } from '../src/config.ts'

it('defaults startup greeting to speak and honors explicit off or voiceBroadcast=false fallback', () => {
  const state = initialState()
  expect(startupGreetingSettings(state.profile)).toMatchObject({ enabled: true, mode: 'speak' })
  expect(startupGreetingSettings({ ...state.profile, voiceBroadcast: true })).toMatchObject({ enabled: true, mode: 'speak' })
  expect(startupGreetingSettings({ ...state.profile, voiceBroadcast: false })).toMatchObject({ enabled: true, mode: 'display' })
})

it('omits automatic mood status tail on default startup greetings', () => {
  const greeting = buildStartupGreeting({ name: '大肥鱼', moodLabel: '平静', now: new Date('2026-11-24T13:00:00') })
  expect(greeting).not.toContain('今日状态')
  expect(greeting).not.toContain('平静')
})

it.each([{ mode: 'off', enabled: true }, { mode: 'speak', enabled: false }] as const)(
  'normalizes conflicting persisted greeting preferences for $mode',
  (startupGreeting) => {
    const state = initialState()
    const parsed = parseState({ ...state, profile: { ...state.profile, startupGreeting } }, resolveLimits({}))
    expect(parsed.profile.startupGreeting).toEqual({ ...startupGreeting, enabled: startupGreeting.mode !== 'off' })
  },
)
