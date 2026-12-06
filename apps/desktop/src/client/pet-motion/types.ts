/**
 * 桌宠运动使用的纯几何与物理参数类型。
 *
 * 数值单位：坐标为屏幕 DIP，速度为 DIP/s，时间为秒（另有标注 ms 的常量）。
 * 字段语义沿用 dsh-pet（MIT，Copyright (c) 2026 PC2005-cloud）的 shared/types.ts，
 * 仅保留 Avenlo 桌面窗口需要的子集。
 */

/** 屏幕坐标系中的矩形；右/下缘不含。 */
export interface Rect { x: number; y: number; width: number; height: number }

/** 运行时抛掷参数；由 PetProfile.physics 映射而来。 */
export interface PhysicsParams {
  gravity: number
  restitution: number
  groundFriction: number
  ceilingBounce: boolean
  throwPower: number
}
