/**
 * 搭子模块零依赖基础对象结构守卫叶模块（严格客户端安全）。
 * 供 `service-contracts.ts` 与 `shared.ts` 共享以彻底切断二者之间的运行时循环依赖。
 */

/**
 * 判断未知值是否为非空、非数组的键值对象。
 * @param value - 待检测的未知值。
 * @returns 值为普通键值对象时返回 `true`。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
