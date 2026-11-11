/**
 * Adapted pure functions from dsh-dafeiyu-home@1.3.4:
 * lib/persona.mjs styleOf; lib/persona-evolve.mjs scoreOf/prune;
 * lib/sc/mood.mjs clamp01/applyMoodEvent. Copyright (c) 2026 xingzhu, MIT.
 * Removed IO, private generation, automatic detection and mood histories;
 * neutral defaults and explicit current-state dimensions belong to Avenlo.
 */
import type { CompanionStyle, GrowthTrait, MoodChange, MoodState } from './types.ts'

function int02(value: number | undefined, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(2, Math.trunc(n)))
}
function clamp01(n: number): number {
  const value = Number(n)
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}
/** 规整显式口吻字段；不继承上游粗口或亲密默认设置。 */
export function styleOf(input: Partial<CompanionStyle>): CompanionStyle {
  return {
    length: input.length ?? 'normal', sass: int02(input.sass, 0), cute: int02(input.cute, 0), action: int02(input.action, 0),
    swearLevel: input.swearLevel ?? 'off', swearWords: [...input.swearWords ?? []],
    filler: input.filler ?? false, selfMock: input.selfMock ?? false, custom: input.custom?.trim() ?? '',
  }
}
function scoreOf(item: GrowthTrait, now: number): number {
  const ageDays = Math.max(0, (now - item.updatedAt) / 86_400_000)
  const fresh = Math.max(0, 6 - ageDays) / 2
  return (item.pinned ? 100 : 0) + Math.max(0, item.weight) * 3 + fresh
}
/** 按置顶、权重和新近程度保留完整条目，不截断正文。 */
export function pruneGrowth(items: readonly GrowthTrait[], cap: number, now: number): GrowthTrait[] {
  if (items.length <= cap) return [...items]
  const retained = new Set([...items].sort((a, b) => scoreOf(b, now) - scoreOf(a, now)).slice(0, cap).map(item => item.id))
  return items.filter(item => retained.has(item.id))
}
/** 只选择当前启用的模拟附录，基础人设始终优先。 */
export function visibleGrowth(items: readonly GrowthTrait[], cap: number, now: number): GrowthTrait[] {
  return [...items].filter(item => item.enabled && (item.pinned || item.weight >= 1))
    .sort((a, b) => scoreOf(b, now) - scoreOf(a, now)).slice(0, cap)
}
/** 一个新 Session 从中性状态开始，旧通话/旧心情不自动复活。 */
export function createMood(now: number): MoodState {
  return { label: '平静', current: { energy: 0.5, warmth: 0.3, calm: 0.5 }, updatedAt: now, reason: '当前模拟状态，非用户情绪推断' }
}
/** 显式逻辑工具指令更新数值；不检测用户文本，不保存情绪历史。 */
export function applyMoodEvent(mood: MoodState, change: MoodChange, now: number): MoodState {
  const current = { ...mood.current }
  for (const key of ['energy', 'warmth', 'calm'] as const) current[key] = clamp01(current[key] + (change.deltas?.[key] ?? 0))
  return { label: change.label ?? mood.label, current, updatedAt: now, reason: change.reason }
}
