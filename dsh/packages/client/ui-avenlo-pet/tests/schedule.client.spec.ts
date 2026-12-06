import { expect, it } from 'vitest'
import type { PetActionMeta, PetSchedulerConfig } from '@deepseek-ai/dsh-avenlo-pet/types'
import {
  chooseChatAffectAction,
  chooseClick,
  chooseContextualCueAction,
  chooseDrag,
  chooseExplainReactionAction,
  chooseNext,
  chooseSleep,
  inferChatAffectFromText,
  inferCompanionMoodAffect,
  modulateSchedulerConfig,
  pickNonRepeating,
  selectPreferredFeedingActions,
} from '../src/client/schedule.ts'

const scheduler: PetSchedulerConfig = { top: { idle: 10, turn: 5, move: 5 }, categories: { 小动作: 20, 文字: 10 } }
const actions: PetActionMeta[] = [
  { name: 'idle', role: 'idle', pool: 'idle' },
  { name: 'turn-a', role: 'action', pool: 'turn' },
  { name: 'turn-b', role: 'action', pool: 'turn' },
  { name: 'move-a', role: 'action', pool: 'move', movement: { minDist: 60, maxDist: 240, margin: 20, leadSec: 2, tailSec: 2 } },
  { name: 'small-a', role: 'action', pool: 'category', category: '小动作' },
  { name: 'small-b', role: 'action', pool: 'category', category: '小动作' },
  { name: 'text-a', role: 'action', pool: 'category', category: '文字', noMirror: true },
  { name: 'click-a', role: 'action', pool: 'click' },
  { name: 'drag-a', role: 'action', pool: 'drag' },
  { name: 'sleep-start', role: 'action', pool: 'sleep', sleepPhase: 'start' },
  { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
  { name: 'sleep-end', role: 'action', pool: 'sleep', sleepPhase: 'end' },
]
const state = { facing: 'left' as const, fixed: false, sleeping: false }
const seq = (...values: number[]) => { let index = 0; return () => values[index++] ?? 0 }

it('rolls idle/turn/move/category on the reference 10/5/5/80 scale', () => {
  expect(chooseNext(actions, scheduler, state, seq(0.05))).toMatchObject({ kind: 'idle', action: { name: 'idle' }, loop: true })
  expect(chooseNext(actions, scheduler, state, seq(0.12))).toMatchObject({ kind: 'turn', flipFacing: true })
  expect(chooseNext(actions, scheduler, state, seq(0.17))).toMatchObject({ kind: 'move', movement: { minDist: 60 } })
  expect(chooseNext(actions, scheduler, state, seq(0.99, 0.1, 0.9))).toMatchObject({ kind: 'action', action: { pool: 'category' } })
})

it('fixed mode reuses turn and move time for breathing', () => {
  const fixed = { ...state, fixed: true }
  expect(chooseNext(actions, scheduler, fixed, seq(0.05))).toMatchObject({ kind: 'idle' })
  expect(chooseNext(actions, scheduler, fixed, seq(0.12))).toMatchObject({ kind: 'idle' })
  expect(chooseNext(actions, scheduler, fixed, seq(0.99, 0.9, 0.9))).toMatchObject({ kind: 'action' })
})

it('avoids the current action inside a pool but falls back when the pool has one entry', () => {
  const chosen = chooseNext(actions, scheduler, { ...state, lastAction: 'turn-a' }, seq(0.12, 0.99))
  expect(chosen).toMatchObject({ kind: 'turn', action: { name: 'turn-b' } })
})

it('excludes noMirror categories when facing right and renormalizes', () => {
  const right = { ...state, facing: 'right' as const }
  // 第二次随机数选中文字；右向时文字被排除，只能在 小动作 内选。
  expect(chooseNext(actions, scheduler, right, seq(0.99, 0.9, 0.9))).toMatchObject({ action: { category: '小动作' } })
})

it('picks click and drag actions without excluding the current click', () => {
  expect(chooseClick(actions, seq(0))).toMatchObject({ name: 'click-a' })
  expect(chooseDrag(actions)).toMatchObject({ name: 'drag-a' })
})

it('selects each sleep phase independently', () => {
  expect(chooseSleep(actions, 'start', seq(0))?.name).toBe('sleep-start')
  expect(chooseSleep(actions, 'loop', seq(0))?.name).toBe('sleep-loop')
  expect(chooseSleep(actions, 'end', seq(0))?.name).toBe('sleep-end')
})

it('deterministically modulates scheduler weights from companion mood, vitals, and resting without mutating base', () => {
  const richActions: PetActionMeta[] = [
    ...actions,
    { name: 'eat-snack', role: 'action', pool: 'category', category: '觅食' },
    { name: 'yawn', role: 'action', pool: 'category', category: '打盹' },
    { name: 'cheer', role: 'action', pool: 'category', category: '开心互动' },
  ]
  const baseSnapshot = structuredClone(scheduler)

  const sleepy = modulateSchedulerConfig(scheduler, richActions, {
    vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.8 },
    resting: 'nap',
  })
  expect(sleepy.top.idle).toBeGreaterThan(scheduler.top.idle)
  expect(sleepy.top.move).toBeLessThan(scheduler.top.move)
  expect(sleepy.categories.打盹).toBeGreaterThan(10)

  const hungry = modulateSchedulerConfig(scheduler, richActions, {
    vitals: { hunger: 0.78, thirst: 0.2, sleepiness: 0.1 },
    resting: 'awake',
  })
  expect(hungry.top.move).toBeLessThan(scheduler.top.move)
  expect(hungry.categories.觅食).toBeGreaterThan(10)

  const lively = modulateSchedulerConfig(scheduler, richActions, {
    mood: { energy: 0.85, warmth: 0.8, calm: 0.6 },
    vitals: { hunger: 0.1, thirst: 0.1, sleepiness: 0.1 },
    resting: 'awake',
  })
  expect(lively.action).toBeGreaterThan(80)
  expect(lively.top.move).toBeGreaterThan(scheduler.top.move)
  expect(lively.categories.开心互动).toBeGreaterThan(10)

  const asleep = modulateSchedulerConfig(scheduler, richActions, { resting: 'sleep' })
  expect(asleep.top.move).toBe(0)
  expect(asleep.top.turn).toBe(0)
  expect(asleep.action).toBe(0)
  expect(scheduler).toEqual(baseSnapshot)
})

it('matches sleepy/lively action names inside categories, boosts sleepy action clips, and filters real eating clips first', () => {
  const builtinLikeActions: PetActionMeta[] = [
    { name: 'idle', role: 'idle', pool: 'idle' },
    { name: '哈欠连天', role: 'action', pool: 'category', category: '小动作' },
    { name: '原地小憩沉眠', role: 'action', pool: 'category', category: '小动作' },
    { name: '打瞌睡被惊醒', role: 'action', pool: 'category', category: '小动作' },
    { name: '超大伸懒腰', role: 'action', pool: 'category', category: '小动作' },
    { name: '写代码', role: 'action', pool: 'category', category: '小动作' },
    { name: '摇晃玩耍', role: 'action', pool: 'category', category: '玩耍' },
    { name: '侧身急躁跑', role: 'action', pool: 'baifan' },
    { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
    { name: '吃饭团', role: 'action', pool: 'baifan' },
    { name: '开心小跑', role: 'action', pool: 'baifan' },
    { name: '期待开饭', role: 'action', pool: 'baifan' },
    { name: '工作状态-雀跃庆祝', role: 'action', pool: 'event', category: 'workStatus' },
    { name: '工作状态-思考冒泡', role: 'action', pool: 'event', category: 'workStatus' },
  ]
  const base: PetSchedulerConfig = { top: { idle: 68, turn: 5, move: 5 }, categories: { 小动作: 20, 玩耍: 20 }, action: 22 }
  const sleepy = modulateSchedulerConfig(base, builtinLikeActions, {
    vitals: { hunger: 0.3, thirst: 0.2, sleepiness: 0.82 },
    resting: 'awake',
  })
  expect(sleepy.action).toBeGreaterThan(base.action ?? 0)
  expect(sleepy.categories.小动作).toBeGreaterThan(base.categories.小动作 ?? 0)
  expect(sleepy.categories.玩耍).toBeLessThan(base.categories.玩耍 ?? 100)

  const lively = modulateSchedulerConfig(base, builtinLikeActions, {
    mood: { energy: 0.82, warmth: 0.75, calm: 0.5 },
    vitals: { hunger: 0.2, thirst: 0.2, sleepiness: 0.15 },
    resting: 'awake',
  })
  expect(lively.categories.玩耍).toBeGreaterThan(base.categories.玩耍 ?? 0)

  const orderedFeeding = selectPreferredFeedingActions(builtinLikeActions).map(item => item.name)
  expect(orderedFeeding.slice(0, 2)).toEqual(['吃饭·碗饭', '吃饭团'])
  expect(orderedFeeding[0]).not.toBe('侧身急躁跑')

  expect(chooseExplainReactionAction(builtinLikeActions, 'aha', undefined, seq(0))?.name).toBe('工作状态-雀跃庆祝')
  expect(chooseExplainReactionAction(builtinLikeActions, 'confused', undefined, seq(0))?.name).toBe('工作状态-思考冒泡')
})

it('infers chat affect from companion mood labels including comfort, annoyance, and neutral fallback', () => {
  expect(inferChatAffectFromText('有点生气')).toEqual({ mood: 'angry', intensity: 0.66 })
  expect(inferChatAffectFromText('气鼓鼓')).toEqual({ mood: 'angry', intensity: 0.82 })
  expect(inferChatAffectFromText('有点小别扭')).toEqual({ mood: 'tsundere', intensity: 0.65 })
  expect(inferChatAffectFromText('消了点气')).toEqual({ mood: 'tsundere', intensity: 0.65 })
  expect(inferChatAffectFromText('被安抚好多了')).toEqual({ mood: 'happy', intensity: 0.68 })
  expect(inferChatAffectFromText('暖洋洋')).toEqual({ mood: 'happy', intensity: 0.68 })
  expect(inferChatAffectFromText('平静')).toEqual({ mood: 'neutral', intensity: 0.2 })
})

it('supports anti-repeat pick/click, all 11 semantic action cues, companion mood mapping, and activity/focus-silent modulation', () => {
  const richCatalog: PetActionMeta[] = [
    { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
    { name: '点击回应-元气挥手', role: 'action', pool: 'click' },
    { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
    { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
    { name: '东张西望', role: 'action', pool: 'turn' },
    { name: '工作状态-思考冒泡', role: 'action', pool: 'event', category: 'workStatus' },
    { name: '工作状态-雀跃庆祝', role: 'action', pool: 'event', category: 'workStatus' },
    { name: '碎碎念-对屏碎碎念', role: 'action', pool: 'event', category: 'whisper' },
    { name: '偷吃零食被抓住', role: 'action', pool: 'category', category: '小动作' },
    { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '小动作' },
    { name: '哈欠连天', role: 'action', pool: 'category', category: '小动作' },
    { name: '动物环绕', role: 'action', pool: 'category', category: '玩耍' },
    { name: '期待开饭', role: 'action', pool: 'baifan' },
    { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
  ]
  const items = [{ name: 'a' }, { name: 'b' }]
  expect(pickNonRepeating(items, ['a'], seq(0))?.name).toBe('b')
  expect(chooseClick(richCatalog, seq(0), ['点击回应-元气挥手', '点击回应-开心跃动'])?.name).toBe('点击回应-元气挥手')

  const cues = ['greet', 'care', 'tease', 'think', 'listen', 'scold', 'comfort', 'celebrate', 'sleepy', 'hungry', 'thirsty'] as const
  for (const cue of cues) {
    expect(chooseContextualCueAction(richCatalog, cue, [], seq(0))).toBeDefined()
  }

  expect(inferCompanionMoodAffect('心情暖洋洋')).toBe('happy')
  expect(inferCompanionMoodAffect('有点生气')).toBe('angry')
  expect(inferCompanionMoodAffect('害羞脸红')).toBe('shy')

  const base: PetSchedulerConfig = { top: { idle: 20, turn: 10, move: 10 }, categories: { 吃什么: 10, 玩耍: 10, 小动作: 10 }, action: 60 }
  const dinnerMod = modulateSchedulerConfig(base, richCatalog, { activity: '傍晚散步与晚餐' })
  expect(dinnerMod.categories.吃什么).toBeGreaterThan(10)
  expect(dinnerMod.top.move).toBeGreaterThan(base.top.move)

  const focusMod = modulateSchedulerConfig(base, richCatalog, { vibePreset: 'focus-silent' })
  expect(focusMod.top.move).toBe(0)
  expect(focusMod.top.turn).toBe(0)
  expect(focusMod.action).toBe(0)

  const fullscreenMod = modulateSchedulerConfig(base, richCatalog, { fullscreenSuppressed: true })
  expect(fullscreenMod.top.move).toBe(0)
  expect(fullscreenMod.action).toBe(0)

  const silentMod = modulateSchedulerConfig(base, richCatalog, { silent: true, vibePreset: 'normal-buddy' })
  expect(silentMod.top.move).toBe(0)
  expect(silentMod.top.turn).toBe(0)
  expect(silentMod.action).toBe(0)
})

it('excludes noMirror clips when facing right in chat-affect and explain-reaction, and falls back only when no friendly click exists', () => {
  const onlyAngryClick: PetActionMeta[] = [
    { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
  ]
  expect(chooseClick(onlyAngryClick, seq(0))?.name).toBe('点击回应-傲娇生气')

  const mirrorCatalog: PetActionMeta[] = [
    { name: '点击回应-开心跃动', role: 'action', pool: 'click', noMirror: true },
    { name: '工作状态-雀跃庆祝', role: 'action', pool: 'event', category: 'workStatus' },
    { name: '工作状态-思考冒泡', role: 'action', pool: 'event', category: 'workStatus', noMirror: true },
    { name: '深度思考碎碎念', role: 'action', pool: 'category', category: '小动作' },
  ]
  expect(chooseChatAffectAction(mirrorCatalog, 'happy', 0.7, undefined, seq(0), 'left')?.name).toBe('点击回应-开心跃动')
  expect(chooseChatAffectAction(mirrorCatalog, 'happy', 0.7, undefined, seq(0), 'right')?.name).toBe('工作状态-雀跃庆祝')
  expect(chooseExplainReactionAction(mirrorCatalog, 'confused', undefined, seq(0), 'left')?.name).toBe('工作状态-思考冒泡')
  expect(chooseExplainReactionAction(mirrorCatalog, 'confused', undefined, seq(0), 'right')?.name).toBe('深度思考碎碎念')
})
