import { addBoundedSetEntry } from './host-utils.js'
import { resolveVoiceInputSettle, type SemanticTurnEvaluation } from './semantic-turn.js'

/** 连续发言场景下允许延后提交的最长等待时间（毫秒）。 */
export const VOICE_CONTINUATION_MAX_MS = 6_000

/** 静默期窗口内待合并提交的语音识别与委托输入。 */
export interface PendingVoiceInput {
  final?: { id: string; latestId?: string; mergedIds?: string[]; text: string; observedAt: number }
  delegation?: { id: string; text: string; segmentId?: string }
}

/**
 * 计算用户持续说话活动对连续识别窗口造成的剩余延迟毫秒数（不超过硬上限）。
 * @param input - 当前待提交识别文本、首段观察时间戳、话语停顿时间戳、活跃麦克风活动时间与窗口参数。
 * @returns 需要继续等待的毫秒数；`<= 0` 时表示应立即提交。
 */
export function computeVoiceContinuationRemainingMs(input: {
  readonly observedAt: number
  readonly firstObservedAt?: number
  readonly speechStoppedAt: number | undefined
  readonly inputSpeechActivityAt: number | undefined
  readonly hasOpenSpeechItem: boolean
  readonly turnContinuationMs: number
  readonly now?: number
}): number {
  if (input.inputSpeechActivityAt === undefined) return 0
  const localResume = input.speechStoppedAt !== undefined && input.inputSpeechActivityAt > input.speechStoppedAt
  if (!input.hasOpenSpeechItem && !localResume) return 0
  const anchor = input.firstObservedAt ?? input.observedAt
  const maxDeadline = anchor + Math.max(input.turnContinuationMs * 2, VOICE_CONTINUATION_MAX_MS)
  const rawDeadline = input.inputSpeechActivityAt + input.turnContinuationMs
  const deadline = Math.min(rawDeadline, maxDeadline)
  return deadline - (input.now ?? Date.now())
}

/** 缓冲并定时合并静默窗口内的连续 ASR 定稿与实时委托输入。 */
export class VoiceInputBuffer {
  /** 待合句提交的最终识别文本及可选委托草稿。 */
  pending: PendingVoiceInput | undefined
  /** 当前合并窗口内首条定稿识别文本的观察时间戳（后续追加段不覆盖）。 */
  firstObservedAt: number | undefined
  /** 当前正在进行的 ASR 语音段标识；若提供方未给出标识则为 `null`。 */
  speechItem: string | null | undefined
  /** 最近检测到有效说话能量或进展事件的毫秒时间戳。 */
  speechActivityAt: number | undefined
  /** 最近一条语音段的提供方标识。 */
  lastSegmentId: string | undefined
  /** 最近一次合句等待的语义停顿评分结果。 */
  lastSemanticEvaluation: SemanticTurnEvaluation | undefined
  private readonly closedSegments = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: {
    readonly t0: number
    readonly turnContinuationMs: number
    readonly isTerminated: () => boolean
    readonly getSpeechStoppedAt: () => number | undefined
    readonly onCommit: (pending: PendingVoiceInput) => void
  }) {}

  /** 仅取消当前等待中的合句定时器，保留待提交载荷。 */
  cancelTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** 记录已结束的 ASR 语音段标识，避免后续匿名开窗事件错误清理旧段。 */
  markClosedSegment(id: string): void {
    addBoundedSetEntry(this.closedSegments, id, 64)
  }

  /** 检查指定语音段是否已明确结束。 */
  hasClosedSegment(id: string): boolean {
    return this.closedSegments.has(id)
  }

  /** 若 `itemId` 属于当前待合并提交的定稿语音组，则返回该合并组的最新主段标识。 */
  resolvePendingMergedId(itemId: string): string | undefined {
    const final = this.pending?.final
    if (final === undefined) return undefined
    if (final.id === itemId || final.latestId === itemId || final.mergedIds?.includes(itemId)) {
      return final.latestId ?? final.id
    }
    return undefined
  }

  /** 取消尚未提交的委托与合句，保留 VAD 段号，避免迟到事件再次触发操作。 */
  discardPending(): void {
    this.cancelTimer()
    this.pending = undefined
    this.firstObservedAt = undefined
    this.lastSemanticEvaluation = undefined
  }

  private resetPendingState(): void {
    this.discardPending()
    this.speechItem = undefined
    this.speechActivityAt = undefined
  }

  /** 清空全部待提交缓存、说话状态与定时器。 */
  clear(): void {
    this.resetPendingState()
    this.lastSegmentId = undefined
    this.closedSegments.clear()
  }

  /** 立即清空状态并提交当前暂存的语音输入。 */
  flushNow(): void {
    const current = this.pending
    if (!current || this.options.isTerminated()) { this.cancelTimer(); return }
    this.resetPendingState()
    this.options.onCommit(current)
  }

  private scheduleCommitTimer(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined
      const current = this.pending
      if (current === undefined || this.options.isTerminated()) return
      if (current.final !== undefined) {
        const remaining = computeVoiceContinuationRemainingMs({
          observedAt: current.final.observedAt,
          firstObservedAt: this.firstObservedAt ?? current.final.observedAt,
          speechStoppedAt: this.options.getSpeechStoppedAt(),
          inputSpeechActivityAt: this.speechActivityAt,
          hasOpenSpeechItem: this.speechItem !== undefined,
          turnContinuationMs: this.options.turnContinuationMs,
        })
        if (remaining > 0) {
          console.warn(`[avenlo-voice] +${Date.now() - this.options.t0}ms active speech extends continuation by ${remaining}ms`)
          this.scheduleCommitTimer(remaining)
          return
        }
      }
      this.flushNow()
    }, delayMs)
  }

  /**
   * 直接按固定宽限窗口重设提交定时器，不以历史前段标点做语义缩短；
   * 用于新语音段刚停声、仍在等待远端 ASR 定稿回包的短暂收口期。
   */
  settleWithoutSemanticShortening(delayMs: number): void {
    this.cancelTimer()
    if (this.firstObservedAt === undefined && this.pending?.final !== undefined) {
      this.firstObservedAt = this.pending.final.observedAt
    }
    this.scheduleCommitTimer(delayMs)
  }

  /** 设定或重置合句等待定时器，并结合语义停顿评分与持续人声能量动态调整截止时间。 */
  settle(delayMs: number, creditEndpointSilence = false): void {
    this.cancelTimer()
    if (this.firstObservedAt === undefined && this.pending?.final !== undefined) {
      this.firstObservedAt = this.pending.final.observedAt
    }
    const resolved = resolveVoiceInputSettle({
      pending: this.pending,
      hasOpenSpeechItem: this.speechItem !== undefined,
      baseDelayMs: delayMs,
      maxContinuationMs: this.options.turnContinuationMs,
    })
    this.lastSemanticEvaluation = resolved.evaluation
    // A confirmed speech endpoint and ASR final may be tens of milliseconds apart.
    // Count that silence once. Preserve the full grace period on resumed or unfinished speech.
    if (creditEndpointSilence && this.pending?.final && this.speechItem === undefined && resolved.evaluation?.decision === 'complete') {
      const stoppedAt = this.options.getSpeechStoppedAt()
      if (stoppedAt !== undefined && (this.speechActivityAt === undefined || this.speechActivityAt <= stoppedAt)) {
        const elapsed = Math.max(0, this.pending.final.observedAt - stoppedAt)
        if (elapsed >= resolved.delayMs) this.flushNow()
        else this.scheduleCommitTimer(resolved.delayMs - elapsed)
        return
      }
    }
    this.scheduleCommitTimer(resolved.delayMs)
  }
}
