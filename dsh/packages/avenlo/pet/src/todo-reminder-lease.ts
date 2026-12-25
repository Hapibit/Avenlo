/** 同机 Host 共享的待办提醒租约（持久化在 `avenlo-core.sqlite` `pet_leases` 表 `lease_key = 'todo-reminder'`）。 */
import { randomUUID } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { openPetCoreDb, PetCoreDb, runSerializedForPetDb } from './core-db-client.ts'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { isRecord } from './shared.ts'
import type { ReminderLease, ReminderVersion, TodoRecord } from './todo-types.ts'

export type { ReminderLease, ReminderVersion } from './todo-types.ts'

const TODO_REMINDER_LEASE_KEY = 'todo-reminder'

interface LeaseFile { version: 1; lastNow: number; leases: ReminderLease[] }
/** The to-do store operations required by reminder lease handling. */
export interface ReminderLeaseTodos {
  list(signal?: AbortSignal): Promise<TodoRecord[]>
  markReminded(id: string, updatedAt: number, last: number | null, at: number, signal?: AbortSignal, expiresAt?: number): Promise<boolean>
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const ReminderVersionSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  updatedAt: z.number(),
  lastRemindedAt: z.number().nullable(),
})
const ReminderLeaseSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  updatedAt: z.number(),
  lastRemindedAt: z.number().nullable(),
  token: z.string().regex(/^[a-f0-9-]{36}$/),
  expiresAt: z.number(),
}).strict()
const LeaseFileSchema = z.object({
  version: z.literal(1),
  lastNow: z.number(),
  leases: z.array(ReminderLeaseSchema).refine(items => new Set(items.map(i => i.id)).size === items.length),
}).strict()
const validVersion = (value: ReminderVersion): boolean => ReminderVersionSchema.safeParse(value).success
const validLease = (raw: unknown): raw is ReminderLease => ReminderLeaseSchema.safeParse(raw).success

function sameVersion(a: ReminderVersion, b: ReminderVersion): boolean {
  return a.id === b.id && a.updatedAt === b.updatedAt && a.lastRemindedAt === b.lastRemindedAt
}

function sameLease(a: ReminderLease, b: ReminderLease): boolean {
  return a.token === b.token && sameVersion(a, b) && a.expiresAt === b.expiresAt
}

function readLeaseFileInTx(prepare: (sql: string) => StatementSync): LeaseFile {
  const row = prepare('SELECT payload_json FROM pet_leases WHERE lease_key = ?').get(TODO_REMINDER_LEASE_KEY)
  if (row === undefined) return { version: 1, lastNow: 0, leases: [] }
  if (!isRecord(row) || typeof row['payload_json'] !== 'string') throw new Error('Invalid reminder lease file')
  let value: unknown
  try { value = JSON.parse(row['payload_json']) }
  catch { throw new Error('Invalid reminder lease file') }
  const parsed = LeaseFileSchema.safeParse(value)
  if (!parsed.success) throw new Error('Invalid reminder lease file')
  return parsed.data
}

function writeLeaseFileInTx(prepare: (sql: string) => StatementSync, file: LeaseFile): void {
  const maxExpiry = file.leases.reduce((acc, item) => Math.max(acc, item.expiresAt), file.lastNow)
  prepare(
    `INSERT INTO pet_leases (lease_key, token, expires_at, payload_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(lease_key) DO UPDATE SET
       token = excluded.token,
       expires_at = excluded.expires_at,
       payload_json = excluded.payload_json`,
  ).run(TODO_REMINDER_LEASE_KEY, TODO_REMINDER_LEASE_KEY, maxExpiry, JSON.stringify(file))
}

/** 基于 `avenlo-core.sqlite` (`pet_leases`) 的跨进程待办提醒租约管理器。 */
export class TodoReminderLeases {
  private readonly db: PetCoreDb
  private readonly ownsDb: boolean
  private readonly todos: ReminderLeaseTodos
  private readonly now: () => number

  constructor(
    targetPathOrDb: string | AvenloCoreDbPort | PetCoreDb,
    todos: ReminderLeaseTodos,
    now: () => number = Date.now,
  ) {
    this.todos = todos
    this.now = now
    this.ownsDb = !(targetPathOrDb instanceof PetCoreDb) && typeof targetPathOrDb === 'string'
    this.db = openPetCoreDb(targetPathOrDb)
  }

  private mutateSync<T>(
    fn: (file: LeaseFile, now: number) => T,
    signal?: AbortSignal,
    options?: { readonly ignoreClock?: boolean },
  ): T {
    signal?.throwIfAborted()
    return this.db.withImmediateTx((_db, prepare) => {
      signal?.throwIfAborted()
      const file = readLeaseFileInTx(prepare)
      let effectiveNow = file.lastNow
      if (options?.ignoreClock !== true) {
        const rawNow = this.now()
        if (!isFiniteNumber(rawNow)) {
          throw new Error('Invalid reminder lease clock timestamp')
        }
        if (rawNow < file.lastNow) {
          console.warn(
            `pet: reminder lease clock moved backwards (${String(rawNow)} < ${String(file.lastNow)}); clamping to ${String(file.lastNow)}`,
          )
          effectiveNow = file.lastNow
        } else {
          effectiveNow = rawNow
          file.lastNow = effectiveNow
        }
      }
      const result = fn(file, effectiveNow)
      signal?.throwIfAborted()
      writeLeaseFileInTx(prepare, file)
      return result
    })
  }

  private serialize<T>(signal: AbortSignal | undefined, task: () => Promise<T> | T): Promise<T> {
    return runSerializedForPetDb(this.db.dbPath, signal, task, 'todo-reminder-lease')
  }

  private async current(version: ReminderVersion, signal?: AbortSignal): Promise<boolean> {
    const todo = (await this.todos.list(signal)).find(item => item.id === version.id)
    return todo !== undefined && !todo.done && todo.dueAt !== null && sameVersion(todo, version)
  }

  /**
   * 按当前待办版本抢占；已有未过期租约时返回 null。
   */
  acquire(version: ReminderVersion, durationMs: number, signal?: AbortSignal): Promise<ReminderLease | null> {
    if (!validVersion(version) || !Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 60_000) {
      throw new Error('Invalid reminder lease request')
    }
    return this.serialize(signal, async () => {
      const isCurrentBefore = await this.current(version, signal)
      const acquired = this.mutateSync((file, now) => {
        file.leases = file.leases.filter(lease => lease.expiresAt > now)
        if (!isCurrentBefore || file.leases.some(lease => lease.id === version.id)) return null
        const lease: ReminderLease = {
          id: version.id,
          updatedAt: version.updatedAt,
          lastRemindedAt: version.lastRemindedAt,
          token: randomUUID(),
          expiresAt: now + durationMs,
        }
        if (!Number.isSafeInteger(lease.expiresAt)) throw new Error('Invalid reminder lease expiry')
        file.leases.push(lease)
        return { ...lease }
      }, signal)
      if (acquired === null) return null
      if (!await this.current(version, signal)) {
        this.releaseDirectBestEffort(acquired)
        return null
      }
      return acquired
    })
  }

  /**
   * 仅本人 token 可释放；他人的租约不受影响。
   */
  release(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    return this.serialize(signal, () => this.mutateSync((file) => {
      const index = file.leases.findIndex(item => sameLease(item, lease))
      if (index < 0) return false
      file.leases.splice(index, 1)
      return true
    }, signal, { ignoreClock: true }))
  }

  /**
   * 展示前核验：此调用结束后仍需在过期前展示，并拒绝迟到回执。
   */
  validate(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    return this.serialize(signal, async () => {
      const initial = this.mutateSync((file, now) => {
        const found = file.leases.find(item => sameLease(item, lease))
        return found !== undefined && now < found.expiresAt ? now : null
      }, signal)
      if (initial === null || !await this.current(lease, signal)) return false
      return this.mutateSync((file, checkedAt) => {
        const effectiveAt = Math.max(checkedAt, initial)
        const found = file.leases.find(item => sameLease(item, lease))
        return found !== undefined && effectiveAt < found.expiresAt
      }, signal)
    })
  }

  /**
   * 仅实际显示回执之后使用；租约锁内再执行待办 CAS。
   */
  confirm(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    const work = this.serialize(signal, async () => {
      const claimed = this.mutateSync((file, now) => {
        const index = file.leases.findIndex(item => sameLease(item, lease))
        if (index < 0) return null
        if (now >= lease.expiresAt) {
          file.leases.splice(index, 1)
          return null
        }
        return now
      }, signal)
      if (claimed === null) return false
      try {
        if (!await this.current(lease, signal)) return false
        const checkedAt = this.mutateSync((file, now) => {
          const effectiveAt = Math.max(now, claimed)
          const found = file.leases.find(item => sameLease(item, lease))
          return found !== undefined && effectiveAt < lease.expiresAt ? effectiveAt : null
        }, signal)
        if (checkedAt === null) return false
        return await this.todos.markReminded(
          lease.id, lease.updatedAt, lease.lastRemindedAt, checkedAt, signal, lease.expiresAt,
        )
      } finally {
        this.releaseDirectBestEffort(lease)
      }
    })
    return work.catch(async (error: unknown) => {
      await this.releaseBestEffort(lease)
      throw error
    })
  }

  private releaseDirectBestEffort(lease: ReminderLease): void {
    try {
      this.mutateSync((file) => {
        const index = file.leases.findIndex(item => sameLease(item, lease))
        if (index < 0) return false
        file.leases.splice(index, 1)
        return true
      }, undefined, { ignoreClock: true })
    } catch (releaseError: unknown) {
      reportPetUnexpectedFallback('todo-lease-release', releaseError)
    }
  }

  private async releaseBestEffort(lease: ReminderLease): Promise<void> {
    try {
      await this.release(lease)
    } catch (releaseError: unknown) {
      reportPetUnexpectedFallback('todo-lease-release', releaseError)
    }
  }

  /**
   * 锁内核验租约和待办，等待真实显示回执后 CAS；显示回调必须响应 signal。
   */
  run(
    lease: ReminderLease, display: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal,
  ): Promise<{ displayed: boolean; confirmed: boolean }> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    const work = this.serialize(signal, async () => {
      const startedAt = this.mutateSync((file, now) => {
        const index = file.leases.findIndex(item => sameLease(item, lease))
        if (index < 0) return null
        if (now >= lease.expiresAt) {
          file.leases.splice(index, 1)
          return null
        }
        return now
      }, signal)
      if (startedAt === null) return { displayed: false, confirmed: false }
      if (!await this.current(lease, signal)) {
        this.releaseDirectBestEffort(lease)
        return { displayed: false, confirmed: false }
      }
      const timer = new AbortController()
      const handle = setTimeout(() => { timer.abort(new Error('reminder lease expired')) }, lease.expiresAt - startedAt)
      const combined = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal])
      try {
        combined.throwIfAborted()
        const displayed = await display(combined)
        combined.throwIfAborted()
        const at = this.mutateSync((file, now) => {
          const effectiveAt = Math.max(now, startedAt)
          const found = file.leases.find(item => sameLease(item, lease))
          return found !== undefined && effectiveAt < lease.expiresAt ? effectiveAt : null
        }, combined)
        if (at === null) return { displayed, confirmed: false }
        const confirmed = displayed && await this.todos.markReminded(
          lease.id, lease.updatedAt, lease.lastRemindedAt, at, combined, lease.expiresAt,
        )
        return { displayed, confirmed }
      } finally {
        clearTimeout(handle)
        this.releaseDirectBestEffort(lease)
      }
    })
    return work.catch(async (error: unknown) => {
      await this.releaseBestEffort(lease)
      throw error
    })
  }

  /** 仅当独立打开连接时关闭底层数据库池句柄。 */
  close(): void {
    if (this.ownsDb) this.db.close()
  }
}
