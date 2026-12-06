/** 同机 Host 共享的待办提醒租约；与待办正文分开保存。 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { TodoRecord } from './todo-types.ts'

/** Identity and modification timestamps required to claim a due to-do. */
export interface ReminderVersion { id: string; updatedAt: number; lastRemindedAt: number | null }
/** Time-limited ownership token for a due reminder delivery. */
export interface ReminderLease extends ReminderVersion { token: string; expiresAt: number }
interface LeaseFile { version: 1; lastNow: number; leases: ReminderLease[] }
/** The to-do store operations required by reminder lease handling. */
export interface ReminderLeaseTodos {
  list(signal?: AbortSignal): Promise<TodoRecord[]>
  markReminded(id: string, updatedAt: number, last: number | null, at: number, signal?: AbortSignal, expiresAt?: number): Promise<boolean>
}
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
function validVersion(value: ReminderVersion): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value.id) && isFiniteNumber(value.updatedAt)
    && (value.lastRemindedAt === null || isFiniteNumber(value.lastRemindedAt))
}
function sameVersion(a: ReminderVersion, b: ReminderVersion): boolean {
  return a.id === b.id && a.updatedAt === b.updatedAt && a.lastRemindedAt === b.lastRemindedAt
}

function sameLease(a: ReminderLease, b: ReminderLease): boolean {
  return a.token === b.token && sameVersion(a, b) && a.expiresAt === b.expiresAt
}
function validLease(raw: unknown): raw is ReminderLease {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const value = raw as ReminderLease
  return Object.keys(value).sort().join(',') === 'expiresAt,id,lastRemindedAt,token,updatedAt'
    && validVersion(value) && typeof value.token === 'string' && /^[a-f0-9-]{36}$/.test(value.token) && isFiniteNumber(value.expiresAt)
}

/** 租约可跨进程争抢；锁只适用于同一台机器和同一 PID 命名空间。 */
export class TodoReminderLeases {
  constructor(private readonly path: string, private readonly todos: ReminderLeaseTodos, private readonly now: () => number = Date.now) {}
  private async transaction<T>(fn: (file: LeaseFile, now: number) => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return withFileLock(this.path, async () => {
      let raw: string | undefined
      try { raw = await readFile(this.path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const value: unknown = raw === undefined ? { version: 1, lastNow: 0, leases: [] } : JSON.parse(raw)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid reminder lease file')
      const file = value as LeaseFile
      const version: unknown = Reflect.get(value, 'version')
      if (Object.keys(file).sort().join(',') !== 'lastNow,leases,version' || version !== 1 || !isFiniteNumber(file.lastNow) || !Array.isArray(file.leases) || !file.leases.every(validLease) || new Set(file.leases.map(item => item.id)).size !== file.leases.length) throw new Error('Invalid reminder lease file')
      const now = this.now()
      if (!isFiniteNumber(now) || now < file.lastNow) throw new Error('Reminder lease clock moved backwards')
      file.lastNow = now
      const result = await fn(file, now)
      signal?.throwIfAborted()
      await writeFileAtomic(this.path, JSON.stringify(file) + '\n', { mode: 0o600, dirMode: 0o700 })
      return result
    }, signal === undefined ? undefined : { signal })
  }
  private async current(version: ReminderVersion, signal?: AbortSignal): Promise<boolean> {
    const todo = (await this.todos.list(signal)).find(item => item.id === version.id)
    return todo !== undefined && !todo.done && todo.dueAt !== null && sameVersion(todo, version)
  }
  /**
   * 按当前待办版本抢占；已有未过期租约时返回 null。
   * @param version Version of the resource or to-do identified by this operation.
   * @param durationMs Requested duration in milliseconds.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The active delivery lease, or `null` when the reminder cannot be claimed.
   */
  acquire(version: ReminderVersion, durationMs: number, signal?: AbortSignal): Promise<ReminderLease | null> {
    if (!validVersion(version) || !Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 60_000) throw new Error('Invalid reminder lease request')
    return this.transaction(async (file, now) => {
      file.leases = file.leases.filter(lease => lease.expiresAt > now)
      if (file.leases.some(lease => lease.id === version.id) || !await this.current(version, signal)) return null
      const lease: ReminderLease = {
        id: version.id, updatedAt: version.updatedAt, lastRemindedAt: version.lastRemindedAt,
        token: randomUUID(), expiresAt: now + durationMs,
      }
      if (!Number.isSafeInteger(lease.expiresAt)) throw new Error('Invalid reminder lease expiry')
      file.leases.push(lease)
      return { ...lease }
    }, signal)
  }
  /**
   * 仅本人 token 可释放；他人的租约不受影响。
   * @param lease Proof of ownership for the pending delivery or update.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns Whether the matching reminder lease was released.
   */
  release(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    return this.transaction((file) => {
      const index = file.leases.findIndex(item => sameLease(item, lease))
      if (index < 0) return false
      file.leases.splice(index, 1); return true
    }, signal)
  }
  /**
   * 展示前核验：此调用结束后仍需在过期前展示，并拒绝迟到回执。
   * @param lease Proof of ownership for the pending delivery or update.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns Whether the given lease still owns a due reminder.
   */
  validate(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    return this.transaction(async (file, now) => {
      const found = file.leases.find(item => sameLease(item, lease))
      if (found === undefined || now >= found.expiresAt || !await this.current(lease, signal)) return false
      const checkedAt = this.now()
      if (!isFiniteNumber(checkedAt) || checkedAt < now) throw new Error('Reminder lease clock moved backwards')
      file.lastNow = checkedAt
      return checkedAt < found.expiresAt
    }, signal)
  }
  /**
   * 仅实际显示回执之后使用；租约锁内再执行待办 CAS。
   * @param lease Proof of ownership for the pending delivery or update.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns Whether display of the reminder was acknowledged under the current lease.
   */
  confirm(lease: ReminderLease, signal?: AbortSignal): Promise<boolean> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    const work = this.transaction(async (file, now) => {
      const index = file.leases.findIndex(item => sameLease(item, lease))
      if (index < 0) return false
      try {
        if (now >= lease.expiresAt || !await this.current(lease, signal)) return false
        const checkedAt = this.now()
        if (!isFiniteNumber(checkedAt) || checkedAt < now) throw new Error('Reminder lease clock moved backwards')
        file.lastNow = checkedAt
        if (checkedAt >= lease.expiresAt) return false
        return await this.todos.markReminded(lease.id, lease.updatedAt, lease.lastRemindedAt, checkedAt, signal, lease.expiresAt)
      } finally { file.leases.splice(index, 1) }
    }, signal)
    return work.catch(async (error: unknown) => {
      try { await this.release(lease) } catch { /* 保留原始失败；过期后可重新抢占。 */ }
      throw error
    })
  }
  /**
   * 锁内核验租约和待办，等待真实显示回执后 CAS；显示回调必须响应 signal。
   * @param lease Proof of ownership for the pending delivery or update.
   * @param display Display bounds used to place the renderer window.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns Whether the reminder was displayed and its lease was confirmed.
   */
  run(
    lease: ReminderLease, display: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal,
  ): Promise<{ displayed: boolean; confirmed: boolean }> {
    if (!validLease(lease)) throw new Error('Invalid reminder lease')
    const work = this.transaction(async (file, now) => {
      const index = file.leases.findIndex(item => sameLease(item, lease))
      if (index < 0) return { displayed: false, confirmed: false }
      if (now >= lease.expiresAt || !await this.current(lease, signal)) {
        file.leases.splice(index, 1)
        return { displayed: false, confirmed: false }
      }
      const timer = new AbortController()
      const handle = setTimeout(() =>{  timer.abort(new Error('reminder lease expired')) }, lease.expiresAt - now)
      const combined = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal])
      try {
        combined.throwIfAborted()
        const displayed = await display(combined)
        combined.throwIfAborted()
        const at = this.now()
        if (!isFiniteNumber(at) || at < now) throw new Error('Reminder lease clock moved backwards')
        if (at >= lease.expiresAt) return { displayed, confirmed: false }
        file.lastNow = at
        const confirmed = displayed && await this.todos.markReminded(
          lease.id, lease.updatedAt, lease.lastRemindedAt, at, combined, lease.expiresAt,
        )
        return { displayed, confirmed }
      } finally { clearTimeout(handle); file.leases.splice(index, 1) }
    }, signal)
    return work.catch(async (error: unknown) => {
      try { await this.release(lease) } catch { /* 保留原始失败；过期后可重新抢占。 */ }
      throw error
    })
  }
}
