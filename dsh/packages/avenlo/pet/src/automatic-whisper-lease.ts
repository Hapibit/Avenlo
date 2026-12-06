/** 同一机器的 Host 使用共享文件锁和到期租约协调自动碎碎念。 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

type LeaseRecord = { token: string; observedAt: number; expiresAt: number; nextEligibleAt: number }

/** 文件锁不支持不同机器或 PID 命名空间共享目录。 */
export class AutomaticWhisperLease {
  constructor(private readonly path: string, private readonly clock: () => number = Date.now) {}

  private async read(): Promise<LeaseRecord | undefined> {
    let raw: string
    try { raw = await readFile(this.path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) throw new Error('pet: invalid whisper lease')
    const { token, observedAt, expiresAt, nextEligibleAt } = value as Partial<LeaseRecord>
    if (typeof token !== 'string' || !token
      || typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt < 0
      || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= observedAt
      || typeof nextEligibleAt !== 'number' || !Number.isSafeInteger(nextEligibleAt) || nextEligibleAt < 0) {
      throw new Error('pet: invalid whisper lease')
    }
    return { token, observedAt, expiresAt, nextEligibleAt }
  }

  /**
   * 尝试取得两分钟租约，同时登记全 Host 的下次最早时间；异常或时钟回退时调用方须保持关闭。
   * @param signal Cancellation signal for the owning request or subscription.
   * @param nextDelayMs Delay in milliseconds before the next eligible action.
   * @returns The new lease token or `null` if another consumer owns the slot.
   */
  async acquire(signal: AbortSignal, nextDelayMs: number): Promise<string | null> {
    if (!Number.isSafeInteger(nextDelayMs) || nextDelayMs < 120_000 || nextDelayMs > 2_147_483_647) throw new RangeError('pet: invalid automatic whisper delay')
    await mkdir(dirname(this.path), { recursive: true })
    return withFileLock(this.path, async () => {
      signal.throwIfAborted()
      const previous = await this.read(), now = this.clock()
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + nextDelayMs)
        || (previous && (now < previous.observedAt || now < previous.expiresAt || now < previous.nextEligibleAt))) return null
      const token = randomUUID()
      const record: LeaseRecord = { token, observedAt: now, expiresAt: now + 120_000, nextEligibleAt: now + nextDelayMs }
      await writeFileAtomic(this.path, JSON.stringify(record), { mode: 0o600 })
      return token
    }, { signal })
  }

  /**
   * 在锁内校验令牌和时钟后同步发布；发布前后不能有异步等待。
   * @param token Token identifying the current owner or pending operation.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param publish Callback used to deliver the committed state change.
   * @returns The committed operation result, or `null` when the lease no longer matches.
   */
  async commit<T>(token: string, signal: AbortSignal, publish: () => T): Promise<T | null> {
    return withFileLock(this.path, async () => {
      signal.throwIfAborted()
      const record = await this.read(), now = this.clock()
      if (!record || record.token !== token || !Number.isSafeInteger(now)
        || now < record.observedAt || now >= record.expiresAt) return null
      record.observedAt = now
      await writeFileAtomic(this.path, JSON.stringify(record), { mode: 0o600 })
      signal.throwIfAborted()
      return publish()
    }, { signal })
  }
}
