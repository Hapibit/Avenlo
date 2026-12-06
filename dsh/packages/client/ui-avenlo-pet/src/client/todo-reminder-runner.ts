import { pickReminder, reminderText } from './todo-policy.ts'
import type { TodoRecord } from '@deepseek-ai/dsh-avenlo-pet/types'

/** 外部必须以真实显示和播放回执作为成功；回调须响应取消。 */
export interface TodoReminderRunnerOptions {
  todos: {
    list(signal: AbortSignal): Promise<TodoRecord[]>
    markReminded(id: string, updatedAt: number, lastRemindedAt: number | null, at: number, signal: AbortSignal): Promise<boolean>
  }
  /** 挑选到期项后按其准确版本准备资源；false 表示跳过。 */
  prepare?(todo: TodoRecord, now: number, signal: AbortSignal): Promise<boolean>
  /** 每次准备尝试结束时调用，释放尚未消费的资源。 */
  cleanup?(): void
  selectSpeaker(signal: AbortSignal): Promise<string | null>
  display(speaker: string, text: string, durationMs: number, signal: AbortSignal): Promise<boolean>
  /** 调用方必须在允许发声且不打断现有任务时才播放；played 仅代表实际播放回执。 */
  voice?(speaker: string, text: string, signal: AbortSignal): Promise<'played' | 'skipped' | 'failed'>
  /** 可选本地化提醒文案构造器；未提供时使用默认词典模板。 */
  formatReminder?: (todo: TodoRecord, now: number) => string
  now?: () => number
  intervalMs?: number
  timeoutMs?: number
}
/** Outcome classes emitted by one reminder cycle. */
export type TodoReminderOutcome =
  | { status: 'idle' | 'unavailable' | 'display-unconfirmed' | 'stale' | 'cancelled' | 'busy' }
  | { status: 'displayed'; voice: 'played' | 'skipped' | 'failed' }

/** 仅负责一次显示后的确认及轮询，调用方拥有桌宠选择和音画回执。 */
export class TodoReminderRunner {
  private active: Promise<TodoReminderOutcome> | undefined
  private controller: AbortController | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private disposed = false
  private epoch = 0
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly timeoutMs: number
  constructor(private readonly options: TodoReminderRunnerOptions) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? 60_000
    this.timeoutMs = options.timeoutMs ?? 20_000
    if (!Number.isFinite(this.intervalMs) || this.intervalMs <= 0 || !Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error('Invalid reminder timing')
  }
  /**
   * 同一 runner 最多一拍；超时后等待回调退出才允许下一拍。
   * @returns The outcome of this reminder read, claim, and delivery cycle.
   */
  async tick(): Promise<TodoReminderOutcome> {
    if (this.disposed) return { status: 'cancelled' }
    if (this.active) return { status: 'busy' }
    const controller = new AbortController()
    this.controller = controller
    const timeout = setTimeout(() =>{  controller.abort(new Error('reminder timeout')) }, this.timeoutMs)
    let committed = false
    const work = this.run(controller.signal, () => { committed = true })
    this.active = work
    void work.then(() =>{  this.finish(work, timeout) }, () =>{  this.finish(work, timeout) })
    return new Promise((resolve, reject) => {
      const cancelled = () => { cleanup(); resolve(committed ? { status: 'displayed', voice: 'failed' } : { status: 'cancelled' }) }
      const cleanup = () =>{  controller.signal.removeEventListener('abort', cancelled) }
      controller.signal.addEventListener('abort', cancelled, { once: true })
      if (controller.signal.aborted) cancelled()
      void work.then((value) => { cleanup(); resolve(value) }, (error: unknown) => {
        cleanup()
        if (controller.signal.aborted) resolve({ status: 'cancelled' })
        else reject(error instanceof Error ? error : new Error('Reminder cycle failed', { cause: error }))
      })
    })
  }
  private finish(work: Promise<TodoReminderOutcome>, timeout: ReturnType<typeof setTimeout>): void {
    clearTimeout(timeout)
    if (this.active === work) { this.active = undefined; this.controller = undefined }
  }
  private async run(signal: AbortSignal, onCommitted: () => void): Promise<TodoReminderOutcome> {
    signal.throwIfAborted()
    const now = this.now(), due = pickReminder(await this.options.todos.list(signal), now)
    signal.throwIfAborted()
    if (!due) return { status: 'idle' }
    const speaker = await this.options.selectSpeaker(signal)
    signal.throwIfAborted()
    if (!speaker) return { status: 'unavailable' }
    try {
      if (this.options.prepare && !await this.options.prepare(due.todo, now, signal)) return { status: 'unavailable' }
      signal.throwIfAborted()
      const text = (this.options.formatReminder ?? reminderText)(due.todo, now)
      const displayed = await this.options.display(speaker, text, 10_000, signal)
      signal.throwIfAborted()
      if (!displayed) return { status: 'display-unconfirmed' }
      const marked = await this.options.todos.markReminded(due.todo.id, due.todo.updatedAt, due.todo.lastRemindedAt, now, signal)
      if (!marked) { signal.throwIfAborted(); return { status: 'stale' } }
      onCommitted()
      signal.throwIfAborted()
      let voice: 'played' | 'skipped' | 'failed' = 'skipped'
      if (this.options.voice) {
        try { voice = await this.options.voice(speaker, text, signal) } catch (error) { if (signal.aborted) throw error; voice = 'failed' }
      }
      signal.throwIfAborted()
      return { status: 'displayed', voice }
    } finally { this.options.cleanup?.() }
  }
  /**
   * 即时检查并在每拍结束后安排下一拍；错误交给调用方。
   * @param onError Callback receiving failures from the owned operation.
   */
  start(onError: (error: unknown) => void): void {
    if (this.disposed) throw new Error('Reminder runner disposed')
    if (this.started) return
    this.started = true
    const epoch = ++this.epoch
    const current = () => this.started && this.epoch === epoch
    const cycle = async () => {
      if (!current()) return
      try { await this.tick() } catch (error) { onError(error) }
      if (current()) this.timer = setTimeout(() => { void cycle() }, this.intervalMs)
    }
    void cycle()
  }
  /** 停止后允许重新启动；撤销当前拍。 */
  stop(): void {
    this.started = false
    this.epoch++
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.controller?.abort(new Error('reminder stopped'))
  }
  /** Stop the reminder cycle and invalidate pending work. */
  dispose(): void { this.stop(); this.disposed = true }
}
