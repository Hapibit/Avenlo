/**
 * 可抢占 L0–L3 协作式后台空闲调度器（`One Owner`）。
 * 按严格优先级调度脏写刷盘（L0）、0-LLM 切片维护（L1）、可中止向量回填（L2）与预算门控 LLM 扩写（L3），
 * 在新轮次开始（`notifyTurnStart()`）时立即中止在途 L2/L3 任务并让出事件循环。
 */
import { types } from 'node:util'
import { type BudgetLedger, reserveBackgroundExtraCall } from './budget-ledger.ts'
import { isAbortError, pickDefined } from './internal-helpers.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'

/** 空闲调度任务分层：`L0` 脏刷盘、`L1` 0-LLM 维护切片、`L2` 向量回填、`L3` 预算门控 LLM 扩写。 */
export type IdleTaskTier = 'L0' | 'L1' | 'L2' | 'L3'
/** L1 维护任务单 tick 默认时间片预算（毫秒）。 */
export const DEFAULT_IDLE_L1_BUDGET_MS = 8
/** `notifyTurnIdle()` 后自动触发空闲 tick 的默认延迟（毫秒）。 */
export const DEFAULT_IDLE_DELAY_MS = 250

const DEFAULT_L3_TOKEN_COST = 1_024
const MAX_L0_DRAIN_PASSES = 8
const MAX_L1_CONTINUATIONS_PER_IDLE = 4

/** 传递给已注册空闲任务的执行上下文。 */
export interface IdleTaskContext {
  readonly signal: AbortSignal
  readonly budgetMs: number
  readonly tier: IdleTaskTier
  readonly nowMs: number
}

/** 注册到 {@link MemoryIdleScheduler} 的后台任务定义。 */
export interface IdleScheduledTask {
  readonly id: string
  readonly tier: IdleTaskTier
  readonly run: (ctx: IdleTaskContext) => Promise<void> | void
  readonly minIntervalMs?: number
  readonly shouldRun?: () => boolean
  readonly estimatedTokenCost?: number
  readonly budgetWindow?: string
}

/** 单次确定性空闲 tick 的执行控制参数。 */
export interface IdleTickOptions {
  readonly maxL1Ms?: number
  readonly allowL2?: boolean
  readonly allowL3?: boolean
}

/** 单次 {@link MemoryIdleScheduler.runIdleTick} 的结构化执行摘要。 */
export interface IdleTickSummary {
  readonly ranL0: readonly string[]
  readonly ranL1: readonly string[]
  readonly ranL2: readonly string[]
  readonly ranL3: readonly string[]
  readonly skippedBudgetL3: readonly string[]
  readonly l1ElapsedMs: number
  readonly l1BudgetExceeded: boolean
  readonly preempted: boolean
  readonly turnActive: boolean
}

/** {@link MemoryIdleScheduler} 构造配置项。 */
export interface MemoryIdleSchedulerOptions {
  readonly idleDelayMs?: number
  readonly defaultMaxL1Ms?: number
  readonly budgetLedger?: BudgetLedger
  readonly budgetWindow?: string
  readonly defaultL3TokenCost?: number
  readonly now?: () => number
  readonly hrNow?: () => number
  readonly onTaskError?: (taskId: string, tier: IdleTaskTier, error: unknown) => void
}

function nonNegativeOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

type SchedulerLifecycleState = 'idle' | 'turn-active' | 'disposed'

interface RegisteredTaskEntry {
  readonly task: IdleScheduledTask
  lastRunAtMs: number
}

/**
 * 记忆子系统统一后台空闲调度器：
 * 保证 `L0` 脏写永不丢弃、`L1` 0-LLM 维护切片 `<= 8ms/tick`、
 * `L2`/`L3` 在新轮次开始时瞬时中止，且定时器全部 `unref()` 不阻塞进程退出。
 */
export class MemoryIdleScheduler {
  private readonly idleDelayMs: number
  private readonly defaultMaxL1Ms: number
  private readonly budgetLedger: BudgetLedger | undefined
  private readonly budgetWindow: string | undefined
  private readonly defaultL3TokenCost: number
  private readonly now: () => number
  private readonly hrNow: () => number
  private readonly onTaskError: ((taskId: string, tier: IdleTaskTier, error: unknown) => void) | undefined

  private state: SchedulerLifecycleState = 'idle'
  private stoppedSync = false
  private readonly tasks = new Map<string, RegisteredTaskEntry>()
  private readonly l0Queue = new Map<string, () => Promise<void> | void>()
  private l0DrainInFlight: Promise<readonly string[]> | undefined
  private activePreemptibleController: AbortController | undefined
  private tickInFlight = false
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private continuationTimer: ReturnType<typeof setTimeout> | undefined
  private continuationCount = 0
  private l1Cursor = 0

  /**
   * 创建可抢占 L0–L3 协作式空闲调度器实例。
   * @param options - 可选延迟、时间片预算、预算账本与时钟配置。
   */
  constructor(options: MemoryIdleSchedulerOptions = {}) {
    this.idleDelayMs = Math.trunc(nonNegativeOrDefault(options.idleDelayMs, DEFAULT_IDLE_DELAY_MS))
    this.defaultMaxL1Ms = nonNegativeOrDefault(options.defaultMaxL1Ms, DEFAULT_IDLE_L1_BUDGET_MS)
    this.budgetLedger = options.budgetLedger
    this.budgetWindow = options.budgetWindow
    const cost = options.defaultL3TokenCost
    this.defaultL3TokenCost = cost !== undefined && Number.isSafeInteger(cost) && cost > 0 ? cost : DEFAULT_L3_TOKEN_COST
    this.now = options.now ?? Date.now
    this.hrNow = options.hrNow ?? (() => performance.now())
    this.onTaskError = options.onTaskError
  }

  /**
   * 注册一个分层后台任务；重复 ID 会覆盖旧任务定义。
   * @param task - 待注册的任务定义。
   * @returns 幂等的取消注册函数。
   */
  register(task: IdleScheduledTask): () => void {
    if (task.id.trim().length === 0) {
      throw /* plain-error: invalid task registration argument */ new RangeError('memory: idle task id must not be empty')
    }
    if (this.state === 'disposed') return () => {}
    const entry: RegisteredTaskEntry = { task, lastRunAtMs: Number.NEGATIVE_INFINITY }
    this.tasks.set(task.id, entry)
    return () => {
      if (this.tasks.get(task.id) === entry) this.tasks.delete(task.id)
    }
  }

  /**
   * 排队一个按 `id` 去重的 `L0` 脏写刷盘任务（活跃轮次期间也不会被丢弃）。
   * @param id - 刷盘任务去重标识。
   * @param run - 待执行的同步或异步刷盘函数。
   */
  scheduleL0(id: string, run: () => Promise<void> | void): void {
    if (id.trim().length === 0 || this.state === 'disposed') return
    this.l0Queue.set(id, run)
  }

  /** 通知调度器新对话轮次已开始：立即中止在途 `L2`/`L3` 控制器并暂停 `L1`–`L3` 调度。 */
  notifyTurnStart(): void {
    if (this.state === 'disposed') return
    this.state = 'turn-active'
    this.clearIdleTimer()
    this.clearContinuationTimer()
    this.continuationCount = 0
    this.abortPreemptible(new DOMException('Preempted by active turn', 'AbortError'))
  }

  /** 通知调度器当前轮次已进入空闲态，使用 `unref()` 定时器异步安排协作式空闲 tick。 */
  notifyTurnIdle(): void {
    if (this.state === 'disposed') return
    this.state = 'idle'
    this.clearIdleTimer()
    this.clearContinuationTimer()
    this.continuationCount = 0
    const timer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.isIdle()) void this.runIdleTick()
    }, this.idleDelayMs)
    timer.unref()
    this.idleTimer = timer
  }

  /**
   * 排空所有已排队的 `L0` 脏刷盘与就绪的已注册 `L0` 任务。
   * @returns 全部待刷盘 `L0` 任务执行完毕后解析。
   */
  async flushL0(): Promise<void> { await this.drainL0() }

  /**
   * 执行单步确定性空闲调度 tick（严格按 `L0 -> L1 -> L2 -> L3` 顺序，支持测试直接驱动）。
   * @param options - 可选单次 tick 的 `L1` 预算与 `L2`/`L3` 开关配置。
   * @returns 本次 tick 各层执行与抢占统计摘要。
   */
  async runIdleTick(options: IdleTickOptions = {}): Promise<IdleTickSummary> {
    if (this.tickInFlight) {
      return {
        ranL0: [], ranL1: [], ranL2: [], ranL3: [], skippedBudgetL3: [],
        l1ElapsedMs: 0, l1BudgetExceeded: false, preempted: false, turnActive: this.state === 'turn-active',
      }
    }
    this.tickInFlight = true
    this.clearContinuationTimer()
    let activeController: AbortController | undefined
    let shouldScheduleContinuation = false
    try {
      const ranL0 = await this.drainL0()
      const ranL1: string[] = []
      const ranL2: string[] = []
      const ranL3: string[] = []
      const skippedBudgetL3: string[] = []
      let l1ElapsedMs = 0
      let l1BudgetExceeded = false
      let preempted = false
      const makeSummary = (wasPreempted = preempted || !this.isIdle()): IdleTickSummary => ({
        ranL0, ranL1, ranL2, ranL3, skippedBudgetL3,
        l1ElapsedMs, l1BudgetExceeded, preempted: wasPreempted, turnActive: this.state === 'turn-active',
      })
      if (!this.isIdle()) return makeSummary(false)

      const maxL1Ms = nonNegativeOrDefault(options.maxL1Ms, this.defaultMaxL1Ms)
      const controller = new AbortController()
      activeController = controller
      this.activePreemptibleController = controller
      const l1Candidates = this.collectEligibleTasks('L1')
      if (l1Candidates.length > 0) {
        const startIndex = this.l1Cursor % l1Candidates.length
        const ordered = [...l1Candidates.slice(startIndex), ...l1Candidates.slice(0, startIndex)]
        const l1Start = this.hrNow()
        let executedCount = 0
        for (const entry of ordered) {
          if (!this.isIdle() || this.isAborted(controller.signal)) {
            preempted = true
            break
          }
          const elapsedBefore = Math.max(0, this.hrNow() - l1Start)
          if (maxL1Ms === 0 || (executedCount > 0 && elapsedBefore >= maxL1Ms)) {
            l1BudgetExceeded = true
            break
          }
          const completed = await this.executeTaskEntry(entry, controller.signal, Math.max(0, maxL1Ms - elapsedBefore))
          executedCount += 1
          if (completed) ranL1.push(entry.task.id)
          l1ElapsedMs = Math.max(0, this.hrNow() - l1Start)
          if (!this.isIdle() || this.isAborted(controller.signal)) {
            preempted = true
            break
          }
          if (l1ElapsedMs >= maxL1Ms) {
            l1BudgetExceeded = true
            break
          }
        }
        this.l1Cursor = (startIndex + executedCount) % l1Candidates.length
      }
      if (!this.isIdle() || preempted || l1BudgetExceeded) {
        if (this.isIdle() && !preempted && l1BudgetExceeded && this.continuationCount < MAX_L1_CONTINUATIONS_PER_IDLE) {
          shouldScheduleContinuation = this.collectEligibleTasks('L1').length > 0
            || (options.allowL2 !== false && this.collectEligibleTasks('L2').length > 0)
            || (options.allowL3 !== false && this.collectEligibleTasks('L3').length > 0)
        }
        return makeSummary()
      }

      if (options.allowL2 !== false) {
        preempted = await this.runPreemptibleTier('L2', controller.signal, ranL2, skippedBudgetL3)
      }
      if (!preempted && !this.isAborted(controller.signal) && this.isIdle() && options.allowL3 !== false) {
        preempted = await this.runPreemptibleTier('L3', controller.signal, ranL3, skippedBudgetL3)
      }
      if (!preempted) this.continuationCount = 0
      return makeSummary()
    } finally {
      if (activeController !== undefined && this.activePreemptibleController === activeController) {
        this.activePreemptibleController = undefined
      }
      this.tickInFlight = false
      if (shouldScheduleContinuation && this.isIdle()) {
        this.scheduleContinuationTimer(options)
      }
    }
  }

  /**
   * 同步停止调度器：立即进入 `disposed`、取消定时器、中止在途 `L1`–`L3` 控制器，
   * 并同步执行所有非 `async` 的已排队 `L0` 回调（绝不在关闭 SQLite 句柄后遗留悬空异步微任务）。
   */
  stopSync(): void {
    if (this.state === 'disposed') return
    this.state = 'disposed'
    this.stoppedSync = true
    this.clearIdleTimer()
    this.clearContinuationTimer()
    this.continuationCount = 0
    this.abortPreemptible(new DOMException('Idle scheduler disposed', 'AbortError'))
    const queued = [...this.l0Queue.entries()]
    this.l0Queue.clear()
    this.tasks.clear()
    for (const [id, fn] of queued) {
      if (types.isAsyncFunction(fn)) continue
      try {
        const result: unknown = fn()
        if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
          void Promise.resolve(result).catch((error: unknown) => {
            this.reportError(id, 'L0', error)
          })
        }
      } catch (error: unknown) {
        this.reportError(id, 'L0', error)
      }
    }
  }

  /**
   * 销毁调度器：取消定时器、立即中止在途 `L1`–`L3` 任务，并在退出前尽力排空待刷盘 `L0` 任务。
   * @returns 清理完成后解析。
   */
  async dispose(): Promise<void> {
    if (this.state === 'disposed') return
    this.state = 'disposed'
    this.clearIdleTimer()
    this.clearContinuationTimer()
    this.continuationCount = 0
    this.abortPreemptible(new DOMException('Idle scheduler disposed', 'AbortError'))
    await this.drainL0()
    this.tasks.clear()
    this.l0Queue.clear()
  }

  /** @returns 活跃轮次期间返回 `true`。 */
  isTurnActive(): boolean { return this.state === 'turn-active' }
  /** @returns 已销毁时返回 `true`。 */
  isDisposed(): boolean { return this.state === 'disposed' }
  /** @returns 队列中尚未排空的 `L0` 条目数。 */
  pendingL0Count(): number { return this.l0Queue.size }

  private isIdle(): boolean { return this.state === 'idle' }
  private isAborted(signal: AbortSignal): boolean { return signal.aborted }
  private isStoppedSync(): boolean { return this.stoppedSync }

  private async runPreemptibleTier(
    tier: 'L2' | 'L3',
    signal: AbortSignal,
    ranIds: string[],
    skippedBudgetIds: string[],
  ): Promise<boolean> {
    for (const entry of this.collectEligibleTasks(tier)) {
      if (this.isAborted(signal) || !this.isIdle()) return true
      if (tier === 'L3' && !this.tryReserveL3Budget(entry.task)) {
        skippedBudgetIds.push(entry.task.id)
        continue
      }
      const completed = await this.executeTaskEntry(entry, signal, 0)
      if (this.isAborted(signal) || !this.isIdle()) return true
      if (completed) ranIds.push(entry.task.id)
    }
    return false
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private clearContinuationTimer(): void {
    if (this.continuationTimer !== undefined) {
      clearTimeout(this.continuationTimer)
      this.continuationTimer = undefined
    }
  }

  private scheduleContinuationTimer(options: IdleTickOptions): void {
    if (!this.isIdle() || this.continuationTimer !== undefined) return
    this.continuationCount += 1
    const timer = setTimeout(() => {
      this.continuationTimer = undefined
      if (this.isIdle()) void this.runIdleTick(options)
    }, this.idleDelayMs)
    timer.unref()
    this.continuationTimer = timer
  }

  private abortPreemptible(reason: DOMException): void {
    const active = this.activePreemptibleController
    this.activePreemptibleController = undefined
    if (active !== undefined && !active.signal.aborted) active.abort(reason)
  }

  private collectEligibleTasks(tier: IdleTaskTier): RegisteredTaskEntry[] {
    const nowMs = this.now()
    const eligible: RegisteredTaskEntry[] = []
    for (const entry of this.tasks.values()) {
      if (entry.task.tier !== tier) continue
      const interval = entry.task.minIntervalMs ?? 0
      if (interval > 0 && nowMs - entry.lastRunAtMs < interval) continue
      if (entry.task.shouldRun !== undefined && !entry.task.shouldRun()) continue
      eligible.push(entry)
    }
    return eligible
  }

  private tryReserveL3Budget(task: IdleScheduledTask): boolean {
    if (this.budgetLedger === undefined) return false
    const raw = task.estimatedTokenCost
    const estimatedCost = raw !== undefined && Number.isSafeInteger(raw) && raw > 0 ? raw : this.defaultL3TokenCost
    return reserveBackgroundExtraCall({
      ledger: this.budgetLedger,
      estimatedCost,
      ...pickDefined({ window: task.budgetWindow ?? this.budgetWindow }),
    }).allowed
  }

  private async drainL0(): Promise<readonly string[]> {
    if (this.l0DrainInFlight !== undefined) await this.l0DrainInFlight
    if (this.isStoppedSync()) return []
    const run = this.drainL0Serial()
    this.l0DrainInFlight = run
    try {
      return await run
    } finally {
      if (this.l0DrainInFlight === run) this.l0DrainInFlight = undefined
    }
  }

  private async drainL0Serial(): Promise<readonly string[]> {
    const executed: string[] = []
    for (let pass = 0; pass < MAX_L0_DRAIN_PASSES; pass += 1) {
      if (this.isStoppedSync()) break
      const queued = [...this.l0Queue.entries()]
      this.l0Queue.clear()
      const registered = pass === 0 ? this.collectEligibleTasks('L0') : []
      if (queued.length === 0 && registered.length === 0) break
      for (const [id, fn] of queued) {
        if (this.isStoppedSync()) break
        try {
          await fn()
          executed.push(id)
        } catch (error: unknown) {
          this.reportError(id, 'L0', error)
        }
      }
      const l0Signal = new AbortController().signal
      for (const entry of registered) {
        if (this.isStoppedSync()) break
        if (await this.executeTaskEntry(entry, l0Signal, 0)) executed.push(entry.task.id)
      }
    }
    return executed
  }

  private async executeTaskEntry(entry: RegisteredTaskEntry, signal: AbortSignal, budgetMs: number): Promise<boolean> {
    const nowMs = this.now()
    entry.lastRunAtMs = nowMs
    try {
      await entry.task.run({ signal, budgetMs, tier: entry.task.tier, nowMs })
      return !signal.aborted
    } catch (error: unknown) {
      if (signal.aborted || isAbortError(error)) return false
      this.reportError(entry.task.id, entry.task.tier, error)
      return false
    }
  }

  private reportError(taskId: string, tier: IdleTaskTier, error: unknown): void {
    if (this.onTaskError !== undefined) {
      this.onTaskError(taskId, tier, error)
      return
    }
    reportMemoryUnexpectedFallback(`idle-scheduler:${tier}:${taskId}`, error)
  }
}
