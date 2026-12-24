import { addBoundedSetEntry, pickDefined } from '../host-utils.js'
import {
  stringField,
  type ClientResponseSlot,
  type PendingSpeakableRetry,
  type UnknownRecord,
} from './client-wire-helpers.js'

const RETRY_CANCEL_WAIT_MS = 200
const BUSY_RETRY_DELAY_MS = 1_500

/** 追踪阿里云 Omni 实时会话的在途响应槽位、取消集合与忙态重试状态机。 */
export class AliyunResponseTracker {
  #nextSlotSeq = 0
  readonly #unclaimedCreates: ClientResponseSlot[] = []
  #currentRequest: ClientResponseSlot | undefined
  readonly #liveServerResponses = new Map<string, { slot?: ClientResponseSlot; cancelled: boolean }>()
  #suppressUnsolicitedCreates = false
  #lastSentSpeakable = false
  #busyAttempts = 0
  #pendingSpeakable: PendingSpeakableRetry | undefined
  readonly #cancelledResponseIds = new Set<string>()
  readonly #audioBargeInCancelledIds = new Set<string>()

  /**
   * 检查当前是否存在等待忙态重试的可播报响应请求。
   * @returns 存在待重试请求时返回 `true`。
   */
  hasPendingSpeakable(): boolean {
    return this.#pendingSpeakable !== undefined
  }

  /**
   * 判断远端当前是否仍有未取消的在途响应。
   * @returns 存在活跃请求或未取消服务端响应时返回 `true`。
   */
  isServerBusy(): boolean {
    if (this.#currentRequest !== undefined) return true
    for (const entry of this.#liveServerResponses.values()) {
      if (!entry.cancelled) return true
    }
    return false
  }

  /**
   * 判断是否存在需要向远端发送取消帧的活跃响应或未认领创建槽位。
   * @returns 需要发送 `response.cancel` 时返回 `true`。
   */
  hasActiveResponseToCancel(): boolean {
    return this.isServerBusy() || this.#unclaimedCreates.some(slot => !slot.cancelled)
  }

  /**
   * 获取当前最近一条未被取消的可见服务端响应 ID。
   * @returns 活跃响应 ID；无可用响应时返回 `undefined`。
   */
  currentVisibleResponseId(): string | undefined {
    return this.#currentRequest?.id
      ?? [...this.#liveServerResponses.entries()].reverse().find(([, entry]) => !entry.cancelled)?.[0]
  }

  /** 在用户停声后解除对服务端主动创建响应的抑制标记，并丢弃已被打断取消的旧续步槽位。 */
  allowUnsolicitedCreates(): void {
    this.#suppressUnsolicitedCreates = false
    for (let i = this.#unclaimedCreates.length - 1; i >= 0; i -= 1) {
      const slot = this.#unclaimedCreates[i]
      if (slot.cancelled && slot.continuation !== undefined) {
        this.#unclaimedCreates.splice(i, 1)
      }
    }
  }

  /** 重置服务端忙态重试计数。 */
  resetBusyAttempts(): void {
    this.#busyAttempts = 0
  }

  /** 清理待执行的可播报重试状态与全部关联定时器。 */
  clearPendingSpeakable(): void {
    const pending = this.#pendingSpeakable
    if (pending === undefined) return
    this.#pendingSpeakable = undefined
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.cancelTimer !== undefined) clearTimeout(pending.cancelTimer)
  }

  /**
   * 取消当前全部在途请求与服务端响应槽位，并可选抑制后续未请求响应。
   * @param suppressUnsolicited - 是否抑制后续服务端主动发起的响应创建。
   * @returns 被取消的最近可见响应 ID（如有）。
   */
  cancelInFlightResponses(suppressUnsolicited: boolean): string | undefined {
    return this.cancelInFlightResponsesDetailed(suppressUnsolicited).primaryId
  }

  /**
   * 取消当前全部在途请求与服务端响应槽位，返回主响应 ID 及全部受影响的响应 ID 列表。
   * 当 `options.audioBargeInOnly` 为 `true`（Skydive 原始 VAD 停嘴打断）时，记录仅停播报标记，
   * 避免后续云端 `response.done(status:'cancelled')` 误杀已通过 ASR 校验的在途桌面操作。
   */
  cancelInFlightResponsesDetailed(
    suppressUnsolicited: boolean,
    options?: { readonly audioBargeInOnly?: boolean },
  ): { readonly primaryId: string | undefined; readonly cancelledIds: readonly string[] } {
    const primaryId = this.currentVisibleResponseId()
    const cancelledIds = this.#markSlotsCancelled(true)
    if (options?.audioBargeInOnly === true) {
      for (const id of cancelledIds) addBoundedSetEntry(this.#audioBargeInCancelledIds, id, 32)
    } else {
      for (const id of cancelledIds) this.#audioBargeInCancelledIds.delete(id)
    }
    if (suppressUnsolicited) this.#suppressUnsolicitedCreates = true
    this.#lastSentSpeakable = false
    this.#busyAttempts = 0
    this.clearPendingSpeakable()
    return { primaryId, cancelledIds }
  }

  /**
   * 按响应增量帧补录尚未登记的非取消服务端响应。
   * @param payload - 服务端下发事件负载。
   */
  trackResponse(payload: UnknownRecord): void {
    const id = stringField(payload, 'response_id')
    if (id === undefined || id.length === 0) return
    if (this.#cancelledResponseIds.has(id)) return
    if (this.#suppressUnsolicitedCreates && this.#currentRequest === undefined) return
    if (!this.#liveServerResponses.has(id)) {
      this.#liveServerResponses.set(id, { cancelled: false })
    }
  }

  /**
   * 判断服务端下发事件是否归属已取消或应被抑制的响应。
   * @param payload - 服务端下发事件负载。
   * @returns 应丢弃该事件时返回 `true`。
   */
  isCancelledPayload(payload: UnknownRecord): boolean {
    const id = stringField(payload, 'response_id')
    if (id !== undefined) {
      if (this.#cancelledResponseIds.has(id) || this.#liveServerResponses.get(id)?.cancelled === true) {
        return true
      }
      return this.#suppressUnsolicitedCreates
        && this.#currentRequest === undefined
        && !this.#liveServerResponses.has(id)
    }
    if (this.#suppressUnsolicitedCreates && this.#currentRequest === undefined) return true
    if (this.#currentRequest !== undefined) {
      return this.#currentRequest.cancelled
        || (this.#currentRequest.id !== undefined && this.#cancelledResponseIds.has(this.#currentRequest.id))
    }
    return this.#liveServerResponses.size > 0 && !this.isServerBusy()
  }

  /**
   * 处理 `response.created` 帧，按 FIFO 认领客户端槽位并判定是否需立即取消及是否由客户端发起。
   * @param id - 服务端新创建的响应 ID。
   * @returns 取消判定及该响应是否认领了客户端 `response.create` 槽位。
   */
  handleResponseCreatedDetailed(
    id: string,
  ): {
    readonly shouldCancel: boolean
    readonly clientInitiated: boolean
    readonly continuation?: { readonly itemId: string; readonly taskId: string }
  } {
    const slot = this.#unclaimedCreates.shift()
    const clientInitiated = slot !== undefined
    if (slot !== undefined) slot.id = id
    const continuation = slot?.continuation
    const shouldCancel = this.#cancelledResponseIds.has(id)
      || (slot !== undefined ? slot.cancelled : this.#suppressUnsolicitedCreates)
    if (shouldCancel) {
      this.#markCancelledResponse(id)
      this.#liveServerResponses.set(id, { ...pickDefined({ slot }), cancelled: true })
      if (slot !== undefined && this.#currentRequest === slot) this.#currentRequest = undefined
      return { shouldCancel: true, clientInitiated, ...(continuation === undefined ? {} : { continuation }) }
    }
    this.#liveServerResponses.set(id, { ...pickDefined({ slot }), cancelled: false })
    return { shouldCancel: false, clientInitiated, ...(continuation === undefined ? {} : { continuation }) }
  }

  /**
   * 处理 `response.created` 帧，按 FIFO 认领客户端槽位并判定是否需立即取消。
   * @param id - 服务端新创建的响应 ID。
   * @returns 该响应已被取消或受抑制、调用方需立即发送取消帧时返回 `true`。
   */
  handleResponseCreated(id: string): boolean {
    return this.handleResponseCreatedDetailed(id).shouldCancel
  }

  /**
   * 处理服务端返回的无害取消确认错误，移除已取消的未认领槽位。
   * @returns 清理后服务端不再繁忙、可以冲刷待重试可播报请求时返回 `true`。
   */
  handleBenignCancelError(): boolean {
    const cancelledIdx = this.#unclaimedCreates.findIndex(slot => slot.cancelled)
    if (cancelledIdx >= 0) this.#unclaimedCreates.splice(cancelledIdx, 1)
    return !this.isServerBusy()
  }

  /**
   * 处理服务端并发响应繁忙错误，并在超出重试预算时降级跳过。
   * @returns 需要调用方安排延迟重试时返回 `'schedule_retry'`，否则返回 `'none'`。
   */
  handleBusyResponseError(): 'none' | 'schedule_retry' {
    if (this.#currentRequest !== undefined && this.#currentRequest.id === undefined) {
      this.#removeUnclaimedSlot(this.#currentRequest)
      this.#currentRequest = undefined
    }
    if (this.#pendingSpeakable !== undefined) {
      if (this.#busyAttempts >= 2) this.#skipBusyResponse()
      return 'none'
    }
    if (this.#lastSentSpeakable) {
      this.#lastSentSpeakable = false
      if (this.#busyAttempts < 2) return 'schedule_retry'
      this.#skipBusyResponse()
    }
    return 'none'
  }

  /**
   * 在服务端持续忙时安排单次延迟重试，并在超时后主动取消卡死响应再重发。
   * @param callbacks - 关闭检查、发送取消帧与冲刷待重试请求的宿主回调。
   */
  scheduleSpeakableRetry(callbacks: {
    readonly isClosed: () => boolean
    readonly sendCancel: (responseId: string) => void
    readonly flushPending: () => void
  }): void {
    this.clearPendingSpeakable()
    const entry: PendingSpeakableRetry = {}
    entry.timer = setTimeout(() => {
      if (this.#pendingSpeakable !== entry || callbacks.isClosed()) return
      entry.timer = undefined
      const stuckId = this.currentVisibleResponseId()
      this.#markSlotsCancelled(true)
      this.#unclaimedCreates.length = 0
      this.#liveServerResponses.clear()
      if (stuckId !== undefined) {
        entry.waitingCancelId = stuckId
        entry.cancelTimer = setTimeout(() => {
          if (this.#pendingSpeakable !== entry || callbacks.isClosed()) return
          entry.cancelTimer = undefined
          entry.waitingCancelId = undefined
          callbacks.flushPending()
        }, RETRY_CANCEL_WAIT_MS)
        callbacks.sendCancel(stuckId)
        return
      }
      callbacks.flushPending()
    }, BUSY_RETRY_DELAY_MS)
    this.#pendingSpeakable = entry
  }

  /**
   * 登记一个新的 `response.create` 客户端占位槽位。
   * @param incrementBusy - 是否递增忙态重试次数。
   * @returns 新创建的占位槽位，供发送失败时回滚使用。
   */
  beginCreateSlot(
    incrementBusy: boolean,
    continuation?: { readonly itemId: string; readonly taskId: string },
  ): ClientResponseSlot {
    this.#suppressUnsolicitedCreates = false
    const slot: ClientResponseSlot = {
      seq: ++this.#nextSlotSeq,
      id: undefined,
      cancelled: false,
      ...(continuation === undefined ? {} : { continuation }),
    }
    this.#unclaimedCreates.push(slot)
    this.#currentRequest = slot
    this.#lastSentSpeakable = true
    if (incrementBusy) this.#busyAttempts += 1
    return slot
  }

  /**
   * 在发送 `response.create` 失败时回滚先前登记的客户端槽位。
   * @param slot - 待回滚的占位槽位。
   */
  rollbackCreateSlot(slot: ClientResponseSlot): void {
    this.#removeUnclaimedSlot(slot)
    if (this.#currentRequest === slot) {
      this.#currentRequest = undefined
      this.#lastSentSpeakable = false
    }
  }

  /**
   * 在服务端空闲且存在待重试可播报请求时消费该重试槽位。
   * @returns 成功消费待重试状态、可立即发送 `response.create` 时返回 `true`。
   */
  consumePendingSpeakable(): boolean {
    if (this.#pendingSpeakable === undefined || this.isServerBusy()) return false
    this.clearPendingSpeakable()
    return true
  }

  /**
   * 处理 `response.done` 帧，结算响应取消状态并判断是否可冲刷待重试请求。
   * @param responseId - 结束响应的标识（可为空）。
   * @param status - 服务端上报的响应结束状态。
   * @returns 响应是否已被取消以及是否应冲刷待重试可播报请求。
   */
  handleResponseDone(
    responseId: string | undefined,
    status: string | undefined,
  ): { readonly wasCancelled: boolean; readonly shouldFlushPending: boolean; readonly audioBargeInOnly: boolean } {
    const liveEntry = responseId === undefined ? undefined : this.#liveServerResponses.get(responseId)
    if (responseId !== undefined) this.#liveServerResponses.delete(responseId)
    const bargeInCancelled = responseId !== undefined && this.#audioBargeInCancelledIds.delete(responseId)
    const wasCancelled = (responseId !== undefined && this.#cancelledResponseIds.has(responseId))
      || liveEntry?.cancelled === true
      || status === 'cancelled'
    const audioBargeInOnly = bargeInCancelled && status !== 'failed' && status !== 'incomplete'
    if (
      this.#currentRequest !== undefined
      && (
        (responseId !== undefined && this.#currentRequest.id === responseId)
        || (responseId === undefined && this.#currentRequest.id === undefined)
      )
    ) {
      if (responseId === undefined) this.#removeUnclaimedSlot(this.#currentRequest)
      this.#currentRequest = undefined
    }
    let shouldFlushPending = false
    if (!this.isServerBusy()) {
      if (this.#pendingSpeakable !== undefined) {
        const waitingId = this.#pendingSpeakable.waitingCancelId
        shouldFlushPending = waitingId === undefined || responseId === undefined || responseId === waitingId
      } else {
        this.#lastSentSpeakable = false
        this.#busyAttempts = 0
      }
    }
    return { wasCancelled, shouldFlushPending, audioBargeInOnly }
  }

  /** 在 WebSocket 重连前清理瞬态槽位与忙态重试状态，保留跨重连去重集合。 */
  resetSocketTransientState(): void {
    this.#unclaimedCreates.length = 0
    this.#liveServerResponses.clear()
    this.#currentRequest = undefined
    this.#suppressUnsolicitedCreates = false
    this.#lastSentSpeakable = false
    this.#busyAttempts = 0
    this.clearPendingSpeakable()
  }

  /** 在会话彻底关闭时取消所有在途状态并清空全部集合与定时器。 */
  close(): void {
    this.cancelInFlightResponses(true)
    this.#unclaimedCreates.length = 0
    this.#liveServerResponses.clear()
    this.#cancelledResponseIds.clear()
    this.#audioBargeInCancelledIds.clear()
  }

  #removeUnclaimedSlot(target: ClientResponseSlot): void {
    const index = this.#unclaimedCreates.indexOf(target)
    if (index >= 0) this.#unclaimedCreates.splice(index, 1)
  }

  #markSlotsCancelled(includeCurrent: boolean): string[] {
    const ids = new Set<string>()
    if (includeCurrent && this.#currentRequest !== undefined) {
      this.#currentRequest.cancelled = true
      if (this.#currentRequest.id) ids.add(this.#currentRequest.id)
      this.#markCancelledResponse(this.#currentRequest.id)
      this.#currentRequest = undefined
    }
    for (const slot of this.#unclaimedCreates) {
      slot.cancelled = true
      if (slot.id) ids.add(slot.id)
      this.#markCancelledResponse(slot.id)
    }
    for (const [id, entry] of this.#liveServerResponses) {
      if (!entry.cancelled) entry.cancelled = true
      if (entry.slot !== undefined) entry.slot.cancelled = true
      ids.add(id)
      this.#markCancelledResponse(id)
    }
    return [...ids]
  }

  #markCancelledResponse(responseId: string | undefined): void {
    if (responseId !== undefined && responseId.length > 0) addBoundedSetEntry(this.#cancelledResponseIds, responseId, 32)
  }

  #skipBusyResponse(): void {
    this.clearPendingSpeakable()
    this.#lastSentSpeakable = false
    this.#busyAttempts = 0
    console.warn('[avenlo-voice] Omni response remained busy after retries; keeping the call open')
  }
}
