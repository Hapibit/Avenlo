import { expect, it } from 'vitest'
import { buildClientStartupGreeting } from '../src/client/uuid.ts'
it('uses custom lines and avoids the last chosen line', () => {
  expect(buildClientStartupGreeting({ name: '鱼', lines: ['  早呀  ', ' 来啦 '], previous: '早呀', random: () => 0 })).toBe('来啦')
})
it('changes the local time-based greeting when the previous line would repeat', () => {
  const options = { name: '鱼', now: new Date(2026, 10, 18, 8), random: () => 0 }
  const first = buildClientStartupGreeting(options)
  expect(buildClientStartupGreeting({ ...options, previous: first })).not.toBe(first)
})
it('omits automatic mood status suffix even when moodLabel is supplied', () => {
  const line = buildClientStartupGreeting({ name: '大肥鱼', moodLabel: '平静', now: new Date(2026, 10, 24, 13), random: () => 0 })
  expect(line).not.toContain('今日状态')
  expect(line).not.toContain('平静')
})
it('filters [早|午|晚|夜] tags and expands {name}/{greeting} placeholders in custom lines', () => {
  const morning = buildClientStartupGreeting({
    name: '大肥鱼',
    lines: ['[早] {greeting}，{name}来冒泡！', '[晚] 夜宵准备好啦', '通用招呼'],
    now: new Date(2026, 10, 24, 8),
    random: () => 0,
  })
  expect(morning).toBe('早安，大肥鱼来冒泡！')

  const noonFallback = buildClientStartupGreeting({
    name: '大肥鱼',
    lines: ['[早] {greeting}，{name}来冒泡！', '[晚] 夜宵准备好啦', '嗨 {name}'],
    now: new Date(2026, 10, 24, 13),
    random: () => 0,
  })
  expect(noonFallback).toBe('嗨 大肥鱼')
})
