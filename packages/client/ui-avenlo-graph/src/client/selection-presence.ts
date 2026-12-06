/** 同一 Session 可能同时有右栏和主栏两个图画布；只有最后一个卸载时才清除内核选区。 */
const mounted = new Map<string, number>()

/**
 * 登记一个图表面。
 * @param sessionId - 所属会话。
 * @returns 释放函数；返回 true 表示这是最后一个表面，应清除远程选区。
 */
export function acquireSelectionSurface(sessionId: string): () => boolean {
  mounted.set(sessionId, (mounted.get(sessionId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return false
    released = true
    const next = (mounted.get(sessionId) ?? 1) - 1
    if (next > 0) { mounted.set(sessionId, next); return false }
    mounted.delete(sessionId)
    return true
  }
}
