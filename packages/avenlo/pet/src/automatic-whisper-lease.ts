/** 同一机器的 Host 使用 `avenlo-core.sqlite` (`pet_leases`) 原子事务协调自动碎碎念租约。 */
import { randomUUID } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { openPetCoreDb, PetCoreDb } from './core-db-client.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { isRecord } from './shared.ts'

const AUTOMATIC_WHISPER_LEASE_KEY = 'automatic-whisper'

const WhisperLeaseSchema = z.object({
  token: z.string().min(1),
  observedAt: z.number().int().nonnegative().refine(n => Number.isSafeInteger(n)),
  expiresAt: z.number().int().refine(n => Number.isSafeInteger(n)),
  nextEligibleAt: z.number().int().nonnegative().refine(n => Number.isSafeInteger(n)),
}).refine(record => record.expiresAt > record.observedAt)

type LeaseRecord = z.infer<typeof WhisperLeaseSchema>

function readLeaseInTx(prepare: (sql: string) => StatementSync): LeaseRecord | undefined {
  const row = prepare('SELECT payload_json FROM pet_leases WHERE lease_key = ?').get(AUTOMATIC_WHISPER_LEASE_KEY)
  if (row === undefined) return undefined
  if (!isRecord(row) || typeof row['payload_json'] !== 'string') throw new Error('pet: invalid whisper lease')
  let raw: unknown
  try { raw = JSON.parse(row['payload_json']) }
  catch { throw new Error('pet: invalid whisper lease') }
  const parsed = WhisperLeaseSchema.safeParse(raw)
  if (!parsed.success) throw new Error('pet: invalid whisper lease')
  return parsed.data
}

function writeLeaseInTx(prepare: (sql: string) => StatementSync, record: LeaseRecord): void {
  prepare(
    `INSERT INTO pet_leases (lease_key, token, expires_at, payload_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(lease_key) DO UPDATE SET
       token = excluded.token,
       expires_at = excluded.expires_at,
       payload_json = excluded.payload_json`,
  ).run(AUTOMATIC_WHISPER_LEASE_KEY, record.token, record.expiresAt, JSON.stringify(record))
}

/** 基于 `avenlo-core.sqlite` (`pet_leases`) 的同机多进程互斥自动碎碎念租约。 */
export class AutomaticWhisperLease {
  private readonly db: PetCoreDb
  private readonly ownsDb: boolean

  constructor(
    targetPathOrDb: string | AvenloCoreDbPort | PetCoreDb,
    private readonly clock: () => number = Date.now,
  ) {
    this.ownsDb = !(targetPathOrDb instanceof PetCoreDb) && typeof targetPathOrDb === 'string'
    this.db = openPetCoreDb(targetPathOrDb)
  }

  /**
   * 尝试取得两分钟租约，同时登记全 Host 的下次最早时间；异常或时钟回退时调用方须保持关闭。
   * @param signal Cancellation signal for the owning request or subscription.
   * @param nextDelayMs Delay in milliseconds before the next eligible action.
   * @returns The new lease token or `null` if another consumer owns the slot.
   */
  acquire(signal: AbortSignal, nextDelayMs: number): Promise<string | null> {
    if (!Number.isSafeInteger(nextDelayMs) || nextDelayMs < 120_000 || nextDelayMs > 2_147_483_647) {
      return Promise.reject(new RangeError('pet: invalid automatic whisper delay'))
    }
    try {
      signal.throwIfAborted()
      const token = this.db.withImmediateTx((_db, prepare) => {
        signal.throwIfAborted()
        const previous = readLeaseInTx(prepare)
        const now = this.clock()
        if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + nextDelayMs)
          || (previous !== undefined && (now < previous.observedAt || now < previous.expiresAt || now < previous.nextEligibleAt))) {
          return null
        }
        const nextToken = randomUUID()
        const record: LeaseRecord = {
          token: nextToken,
          observedAt: now,
          expiresAt: now + 120_000,
          nextEligibleAt: now + nextDelayMs,
        }
        writeLeaseInTx(prepare, record)
        return nextToken
      })
      return Promise.resolve(token)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * 在事务内校验令牌和时钟后同步发布；发布前后不能有异步等待。
   * @param token Token identifying the current owner or pending operation.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param publish Callback used to deliver the committed state change.
   * @returns The committed operation result, or `null` when the lease no longer matches.
   */
  commit<T>(token: string, signal: AbortSignal, publish: () => T): Promise<T | null> {
    try {
      signal.throwIfAborted()
      const outcome = this.db.withImmediateTx((_db, prepare) => {
        signal.throwIfAborted()
        const record = readLeaseInTx(prepare)
        const now = this.clock()
        if (record === undefined || record.token !== token || !Number.isSafeInteger(now)
          || now < record.observedAt || now >= record.expiresAt) {
          return null
        }
        const updated: LeaseRecord = { ...record, observedAt: now }
        writeLeaseInTx(prepare, updated)
        signal.throwIfAborted()
        return publish()
      })
      return Promise.resolve(outcome)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 仅当独立打开连接时关闭底层数据库池句柄。 */
  close(): void {
    if (this.ownsDb) this.db.close()
  }
}
