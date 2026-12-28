/** 阿里云 WebAudio 下行音频播放队列、挂起队列与分段状态辅助模块（纯浏览器安全，零 Node 依赖）。 */
import { disconnectAudioNode, stopAudioNode } from './audio-utils.js'

/** 已排期到 WebAudio 播放图中的单段下行音频记录。 */
export interface QueuedSegment<TTrace = unknown> {
  start: number
  end: number
  duration: number
  rms: number
  node: AudioBufferSourceNode
  buffer: AudioBuffer
  responseId?: string
  trace?: TTrace
}

/** AudioContext 挂起期间暂存的未排期下行音频段。 */
export interface SuspendedSegment<TTrace = unknown> {
  buffer: AudioBuffer
  duration: number
  rms: number
  responseId?: string
  trace?: TTrace
}

/** 均摊 $O(1)$ 出队的头指针队列，避免热路径频繁 `Array.prototype.shift()` 触发整体搬移。 */
export class HeadQueue<T> {
  readonly #items: (T | undefined)[] = []
  #head = 0

  /** 队列当前是否为空。 */
  get empty(): boolean { return this.#head >= this.#items.length }

  /**
   * 将元素追加到队尾。
   * @param item - 待入队的元素。
   */
  push(item: T): void { this.#items.push(item) }

  #compact(): void {
    while (this.#head < this.#items.length && this.#items[this.#head] === undefined) this.#head += 1
    if (this.#head === this.#items.length) {
      this.#items.length = 0
      this.#head = 0
    } else if (this.#head >= 32 && this.#head * 2 >= this.#items.length) {
      let writeIdx = 0
      for (let i = this.#head; i < this.#items.length; i += 1) {
        const value = this.#items[i]
        if (value !== undefined) this.#items[writeIdx++] = value
      }
      this.#items.length = writeIdx
      this.#head = 0
    }
  }

  /**
   * 移除并返回队首有效元素。
   * @returns 队首元素；队列为空时返回 `undefined`。
   */
  shift(): T | undefined {
    if (this.#head >= this.#items.length) return undefined
    const value = this.#items[this.#head]
    this.#items[this.#head] = undefined
    this.#head += 1
    this.#compact()
    return value
  }

  /**
   * 排空队列并按 FIFO 顺序返回全部有效元素。
   * @returns 队列中所有剩余有效元素组成的新数组。
   */
  drain(): T[] {
    const out: T[] = []
    this.forEach((value) => { out.push(value) })
    this.clear()
    return out
  }

  /**
   * 按入队顺序遍历全部有效元素。
   * @param fn - 对每个有效元素调用的回调。
   */
  forEach(fn: (item: T) => void): void {
    for (let i = this.#head; i < this.#items.length; i += 1) {
      const value = this.#items[i]
      if (value !== undefined) fn(value)
    }
  }

  /**
   * 检查队列中是否存在满足断言的有效元素。
   * @param predicate - 元素断言函数。
   * @returns 命中任意元素时返回 `true`，否则返回 `false`。
   */
  some(predicate: (item: T) => boolean): boolean {
    for (let i = this.#head; i < this.#items.length; i += 1) {
      const value = this.#items[i]
      if (value !== undefined && predicate(value)) return true
    }
    return false
  }

  /**
   * 移除并返回首个满足断言的有效元素（队首命中时走 $O(1)$ 快路径）。
   * @param predicate - 匹配待移除元素的断言函数。
   * @returns 被移除的元素；未命中时返回 `undefined`。
   */
  removeFirst(predicate: (item: T) => boolean): T | undefined {
    for (let i = this.#head; i < this.#items.length; i += 1) {
      const value = this.#items[i]
      if (value !== undefined && predicate(value)) {
        this.#items[i] = undefined
        if (i === this.#head) this.#head += 1
        this.#compact()
        return value
      }
    }
    return undefined
  }

  /** 清空队列中所有元素并复位头指针。 */
  clear(): void {
    this.#items.length = 0
    this.#head = 0
  }
}

/**
 * 停止并断开一组已排期音频段对应的 WebAudio 源节点。
 * @param segments - 待回收的已排期音频段列表。
 * @param scopePrefix - 降级日志作用域前缀。
 */
export function retireQueuedSegments<TTrace>(segments: readonly QueuedSegment<TTrace>[], scopePrefix: string): void {
  for (const seg of segments) {
    stopAudioNode(seg.node, `${scopePrefix} stop skipped`)
    disconnectAudioNode(seg.node, `${scopePrefix} disconnect skipped`)
  }
}

/** 扫描当前未结束的已排期音频段，选出用于输出电平与可听追踪的活跃段（不修改队列）。
 * @param queue - 当前已排期的音频段队列。
 * @param now - 当前 `AudioContext.currentTime`（秒）。
 * @returns 命中的活跃段与追踪段；队列中无剩余未播完段时返回 `undefined`。 */
export function selectActivePlaybackSegment<TTrace>(
  queue: HeadQueue<QueuedSegment<TTrace>>,
  now: number,
): { readonly active: QueuedSegment<TTrace>; readonly trace: QueuedSegment<TTrace> } | undefined {
  let firstRemaining: QueuedSegment<TTrace> | undefined
  let activeSeg: QueuedSegment<TTrace> | undefined
  let activeTraceSeg: QueuedSegment<TTrace> | undefined
  queue.forEach((seg) => {
    if (now > 0 && seg.end <= now) return
    firstRemaining ??= seg
    const inWindow = seg.start <= now + 0.06 && seg.end > now
    if (activeSeg === undefined && inWindow) activeSeg = seg
    if (activeTraceSeg === undefined && seg.trace !== undefined && seg.rms > 0.0005 && inWindow) activeTraceSeg = seg
  })
  if (firstRemaining === undefined) return undefined
  const active = activeSeg ?? firstRemaining
  const trace = active.trace !== undefined && active.rms > 0.0005 ? active : (activeTraceSeg ?? active)
  return { active, trace }
}

/** 统计当前已排期队列与挂起队列中的剩余未播音频时长（秒）。
 * @param queued - 已排期音频段队列。
 * @param suspended - 挂起暂存音频段队列。
 * @param now - 当前 `AudioContext.currentTime`（秒）。
 * @returns 已排期剩余秒数与挂起暂存秒数。 */
export function sumRemainingPlaybackSec<TTrace>(
  queued: HeadQueue<QueuedSegment<TTrace>>,
  suspended: HeadQueue<SuspendedSegment<TTrace>>,
  now: number,
): { readonly preSuspendSec: number; readonly suspendedSec: number } {
  let preSuspendSec = 0
  queued.forEach((item) => { preSuspendSec += Math.max(0, item.end - Math.max(now, item.start)) })
  let suspendedSec = 0
  suspended.forEach((item) => { suspendedSec += item.duration })
  return { preSuspendSec, suspendedSec }
}
