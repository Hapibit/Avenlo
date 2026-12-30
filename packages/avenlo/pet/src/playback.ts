/**
 * 选择性改造自 PC2005-cloud/dsh-pet src/host/playback/{store,status}.ts。
 * Copyright (c) 2026 PC2005-cloud. SPDX-License-Identifier: MIT
 * 只记录命令受理和回执；不调用渲染器，不推断实际窗口停止。
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  PetId, PetCommandId, PlaybackId, PlaybackCreate, PlaybackLookup, PlaybackOutcome,
  PlaybackRecord, PlaybackReport, PlaybackStatus, PlaybackStoreOptions, PlaybackWaitResult,
} from './types.ts'

/** 未终态播放记录的安全超时上限，防止丢失终态回执导致僵尸命令永久滞留。 */
export const PLAYBACK_NON_TERMINAL_SAFETY_TTL_MS = 120_000

interface Waiter {
  statuses: ReadonlySet<PlaybackStatus>
  resolve: (result: PlaybackWaitResult) => void
  timer: ReturnType<typeof setTimeout>
}

function isTerminal(status: PlaybackStatus): boolean {
  return status === 'ended' || status === 'failed' || status === 'cancelled'
}

function isReportable(status: unknown): status is Exclude<PlaybackStatus, 'accepted'> {
  return status === 'playing' || status === 'ended' || status === 'failed' || status === 'cancelled'
}

/** 一个拥有者一个实例；无持久化，去重只覆盖记录保留窗口。 */
export class PlaybackStore {
  private readonly records = new Map<PlaybackId, PlaybackRecord>()
  private readonly activeByPet = new Map<PetId, PlaybackId>()
  private readonly commands = new Map<PlaybackCreate['sessionId'], Map<PetCommandId, PlaybackId>>()
  private readonly waiters = new Map<PlaybackId, Set<Waiter>>()
  private readonly now: () => number
  private readonly keepMs: number
  private readonly maxRecords: number
  private sequence = 0
  private disposed = false

  constructor(options: PlaybackStoreOptions) {
    if (!Number.isFinite(options.keepMs) || options.keepMs < 0) throw new RangeError('invalid keepMs')
    if (!Number.isSafeInteger(options.maxRecords) || options.maxRecords < 1) throw new RangeError('invalid maxRecords')
    this.now = options.now
    this.keepMs = options.keepMs
    this.maxRecords = options.maxRecords
  }

  /**
   * 受理已获准动作，同宠物旧命令结算为 cancelled/superseded，不能据此声称画面停止。
   * @param args - 集成层准入后的所属身份与动作名。
   * @returns 新记录或保留窗口内同一命令的快照。
   * @throws 重复命令身份变化、容量满或实例已卸载；失败不撤销原命令。
   */
  create(args: PlaybackCreate): PlaybackRecord {
    if (this.disposed) throw new Error('playback store disposed')
    this.sweep()
    const commandIndex = this.commands.get(args.sessionId)
    const existingId = commandIndex?.get(args.commandId)
    const existing = existingId === undefined ? undefined : this.records.get(existingId)
    if (existing) {
      if (existing.petId !== args.petId || existing.name !== args.name
        || existing.appearanceRevision !== args.appearanceRevision
        || existing.rendererGeneration !== args.rendererGeneration) throw new Error('command identity mismatch')
      return { ...existing }
    }
    if (this.records.size >= this.maxRecords) throw new Error('playback capacity exceeded')
    const previousId = this.activeByPet.get(args.petId)
    const previous = previousId === undefined ? undefined : this.records.get(previousId)
    if (previous) this.update(previous, 'cancelled', 'superseded', false)
    const now = this.now()
    const record: PlaybackRecord = {
      ...args,
      playbackId: brandString<PlaybackId>(`pb-${now.toString(36)}-${(++this.sequence).toString(36)}`),
      status: 'accepted', createdAt: now, updatedAt: now, rendererTerminalReported: false,
    }
    this.records.set(record.playbackId, record)
    this.activeByPet.set(record.petId, record.playbackId)
    const index = commandIndex ?? new Map<PetCommandId, PlaybackId>()
    index.set(record.commandId, record.playbackId)
    this.commands.set(record.sessionId, index)
    return { ...record }
  }

  /**
   * Look up the last known receipt for a playback command.
   * @param lookup - 所属会话与单一请求。
   * @returns 记录快照；其他会话、过期或未知请求不可见。
   */
  get(lookup: PlaybackLookup): PlaybackRecord | undefined {
    this.sweep()
    const record = this.find(lookup)
    return record ? { ...record } : undefined
  }

  /**
   * 校验完整身份后记录渲染回执；playing 保持活跃索引，终态不可倒退。
   * @param report - 渲染器报告；旧形态/实例代次返回 identity-mismatch。
   * @returns 更新、重复、未知、身份不符或非法状态的结论。
   */
  report(report: PlaybackReport): PlaybackOutcome {
    this.sweep()
    const record = this.records.get(report.playbackId)
    if (!record) return 'unknown'
    if (record.sessionId !== report.sessionId || record.petId !== report.petId
      || record.commandId !== report.commandId || record.appearanceRevision !== report.appearanceRevision
      || record.rendererGeneration !== report.rendererGeneration) return 'identity-mismatch'
    if (!isReportable(report.status)) return 'invalid'
    if (isTerminal(record.status) || record.status === report.status) return 'ignored'
    const reason = typeof report.reason === 'string' && report.reason !== '' ? report.reason : undefined
    this.update(record, report.status, reason, isTerminal(report.status))
    return 'ok'
  }

  /**
   * 仅记取消意图；集成层须另行通知渲染器并等待真实回执。
   * @param lookup - 所属会话与请求。 @param reason - 请求原因。
   * @returns ok 表示首次记下请求，绝不表示已停止。
   * @param reason Reason associated with the state transition or rejection.
   */
  requestCancel(lookup: PlaybackLookup, reason?: string): PlaybackOutcome {
    this.sweep()
    const record = this.find(lookup)
    if (!record) return 'unknown'
    if (isTerminal(record.status) || record.cancelRequestedAt !== undefined) return 'ignored'
    record.cancelRequestedAt = this.now()
    record.updatedAt = record.cancelRequestedAt
    if (reason !== undefined) record.cancelReason = reason
    return 'ok'
  }

  /**
   * 渲染器失活或代次失效时终结命令为 cancelled（`rendererTerminalReported: false`），
   * 立即唤醒等待者并释放活跃索引，防止旧代次命令永久滞留。
   * @param lookup - 所属会话与请求。
   * @param reason - 失活原因（默认 `'renderer-invalidated'`）。
   * @returns ok 表示已终结，ignored 表示本就处于终态，unknown 表示无此记录。
   */
  invalidate(lookup: PlaybackLookup, reason = 'renderer-invalidated'): PlaybackOutcome {
    this.sweep()
    const record = this.find(lookup)
    if (!record) return 'unknown'
    if (isTerminal(record.status)) return 'ignored'
    const now = this.now()
    if (record.cancelRequestedAt === undefined) {
      record.cancelRequestedAt = now
      record.cancelReason = reason
    }
    this.update(record, 'cancelled', reason, false)
    return 'ok'
  }

  /**
   * 等目标状态；不同终态、超时或卸载返回 matched=false，均不改动作状态。
   * @param lookup - 所属会话与单一请求。
   * @param statuses - 非空目标状态集合。
   * @param timeoutMs - 非负有限等待毫秒数，最大为平台定时器上限。
   * @returns 单请求快照，未知或其他会话的请求返回 undefined。
   */
  async waitFor(lookup: PlaybackLookup, statuses: readonly PlaybackStatus[], timeoutMs: number): Promise<PlaybackWaitResult | undefined> {
    this.sweep()
    const record = this.find(lookup)
    if (!record) return undefined
    if (statuses.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
      throw new RangeError('invalid playback wait')
    }
    const matched = statuses.includes(record.status)
    if (matched || isTerminal(record.status)) return { record: { ...record }, matched }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        statuses: new Set(statuses), resolve,
        timer: setTimeout(() =>{  this.wake(record, waiter, false) }, timeoutMs),
      }
      waiter.timer.unref()
      const set = this.waiters.get(record.playbackId) ?? new Set<Waiter>()
      set.add(waiter)
      this.waiters.set(record.playbackId, set)
    })
  }

  /** 清理超过显式保留时长的终态记录，以及超过安全 TTL 的滞留未终态记录。 */
  sweep(): void {
    const now = this.now()
    const cancelledNonTerminalTtlMs = Math.max(PLAYBACK_NON_TERMINAL_SAFETY_TTL_MS, this.keepMs * 2)
    const activeNonTerminalTtlMs = Math.max(30 * 60_000, this.keepMs * 2)
    for (const [id, record] of this.records) {
      const terminal = isTerminal(record.status)
      const nonTerminalTtlMs = record.cancelRequestedAt !== undefined ? cancelledNonTerminalTtlMs : activeNonTerminalTtlMs
      if (terminal ? now - record.updatedAt < this.keepMs : now - record.updatedAt < nonTerminalTtlMs) continue
      if (!terminal && this.activeByPet.get(record.petId) === record.playbackId) {
        this.activeByPet.delete(record.petId)
      }
      this.wakeAll(record, true)
      this.records.delete(id)
      const index = this.commands.get(record.sessionId)
      index?.delete(record.commandId)
      if (index?.size === 0) this.commands.delete(record.sessionId)
    }
  }

  /** 释放全部等待与内存；不会上报动作停止，卸载后的新受理会抛错。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const record of this.records.values()) this.wakeAll(record, true)
    this.records.clear()
    this.activeByPet.clear()
    this.commands.clear()
  }

  private find(lookup: PlaybackLookup): PlaybackRecord | undefined {
    const record = this.records.get(lookup.playbackId)
    return record?.sessionId === lookup.sessionId ? record : undefined
  }

  private update(record: PlaybackRecord, status: PlaybackStatus, reason: string | undefined, rendererTerminalReported: boolean): void {
    record.status = status
    record.updatedAt = this.now()
    record.rendererTerminalReported = rendererTerminalReported
    if (status === 'ended') record.endedAt = record.updatedAt
    if (reason !== undefined && isTerminal(status)) record.reason = reason
    if (isTerminal(status) && this.activeByPet.get(record.petId) === record.playbackId) {
      this.activeByPet.delete(record.petId)
    }
    this.wakeAll(record, false)
  }

  private wakeAll(record: PlaybackRecord, forced: boolean): void {
    for (const waiter of [...(this.waiters.get(record.playbackId) ?? [])]) {
      const matched = !forced && waiter.statuses.has(record.status)
      if (forced || matched || isTerminal(record.status)) this.wake(record, waiter, matched)
    }
  }

  private wake(record: PlaybackRecord, waiter: Waiter, matched: boolean): void {
    const set = this.waiters.get(record.playbackId)
    if (!set?.delete(waiter)) return
    clearTimeout(waiter.timer)
    if (set.size === 0) this.waiters.delete(record.playbackId)
    waiter.resolve({ record: { ...record }, matched })
  }
}
