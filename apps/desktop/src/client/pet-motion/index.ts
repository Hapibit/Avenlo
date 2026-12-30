/**
 * 桌宠运动纯函数入口。
 *
 * 算法与常量移植自 dsh-pet（MIT，Copyright (c) 2026 PC2005-cloud）的
 * src/shared/physics/*、src/shared/displays.ts 与 src/shared/motion.ts；
 * 坐标改为屏幕 DIP，身体高度按实际视频比例传入，其余公式保持不变。
 */
import type { PetPhysics } from '@deepseek-ai/dsh-avenlo-pet/types'
import { DEFAULT_PHYSICS } from './constants.ts'
import { rectAtPoint } from './displays.ts'
import type { PhysicsParams, Rect } from './types.ts'

export * from './constants.ts'
export * from './contact.ts'
export * from './displays.ts'
export * from './release.ts'
export * from './score.ts'
export * from './score-popup.ts'
export * from './squash.ts'
export * from './spring.ts'
export * from './throw.ts'
export type { PhysicsParams, Rect } from './types.ts'

const finiteOr = (value: number, fallback: number): number => (Number.isFinite(value) ? value : fallback)

/** PetProfile.physics → 抛掷参数；字段名不同但语义一一对应，非有限值回退默认常量。 */
export const toPhysicsParams = (physics: PetPhysics): PhysicsParams => ({
  gravity: finiteOr(physics.gravity, DEFAULT_PHYSICS.gravity),
  restitution: finiteOr(physics.elasticity, DEFAULT_PHYSICS.restitution),
  groundFriction: finiteOr(physics.friction, DEFAULT_PHYSICS.groundFriction),
  ceilingBounce: physics.topBounce,
  throwPower: finiteOr(physics.force, DEFAULT_PHYSICS.throwPower),
})

/** 一次自主走位的落点；不可达时为 null。 */
export interface TravelPlan {
  dir: 1 | -1
  distance: number
  targetCenterX: number
}

/**
 * 规划一次横向走位：按宠物尺寸缩放配置距离，并检查左右身体缘加 margin 后仍落在工作区并集内。
 * 与原件 planMove 同一可达性语义；坐标是绝对屏幕 DIP。
 */
export const planTravel = (input: {
  centerX: number
  centerY: number
  areas: readonly Rect[]
  bodyWidth: number
  margin: number
  dir: 1 | -1
  minDist: number
  maxDist: number
  random: () => number
}): TravelPlan | null => {
  if (input.areas.length === 0 || !(input.bodyWidth > 0)) return null
  const min = Math.min(input.minDist, input.maxDist)
  const max = Math.max(input.minDist, input.maxDist)
  const distance = min + input.random() * (max - min)
  const targetCenterX = input.centerX + input.dir * distance
  const half = input.bodyWidth / 2
  if (rectAtPoint([...input.areas], targetCenterX - half - input.margin, input.centerY) === null) return null
  if (rectAtPoint([...input.areas], targetCenterX + half + input.margin, input.centerY) === null) return null
  return { dir: input.dir, distance, targetCenterX }
}

/**
 * 双向自主行走规划：优先沿当前朝向尝试；若首选方向撞边或落入空洞且允许折返，则尝试反方向；
 * 双向均无可用空间时返回 null，调用方应取消行走而非原地空跑。
 */
export const planBidirectionalTravel = (input: {
  centerX: number
  centerY: number
  areas: readonly Rect[]
  bodyWidth: number
  margin: number
  dir: 1 | -1
  minDist: number
  maxDist: number
  random: () => number
  allowReverse?: boolean
}): TravelPlan | null => {
  const primary = planTravel(input)
  if (primary !== null) return primary
  if (input.allowReverse === false) return null
  const oppositeDir: 1 | -1 = input.dir === 1 ? -1 : 1
  return planTravel({ ...input, dir: oppositeDir })
}
