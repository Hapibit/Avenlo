import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { TodoReminderLeases, type ReminderLease, type ReminderVersion } from '../src/todo-reminder-lease.ts'
import { TodoStore } from '../src/todo-store.ts'

const runExecFile = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  closeAllPetCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-lease-spec-'))
  tempDirs.push(dir)
  return dir
}

async function tryAcquireInSecondProcess(
  dbPath: string,
  version: ReminderVersion,
  nowMs: number,
): Promise<ReminderLease | null> {
  const todoStoreUrl = new URL('../src/todo-store.ts', import.meta.url).href
  const leaseUrl = new URL('../src/todo-reminder-lease.ts', import.meta.url).href
  const script = [
    `import { TodoStore } from ${JSON.stringify(todoStoreUrl)};`,
    `import { TodoReminderLeases } from ${JSON.stringify(leaseUrl)};`,
    'const dbPath = process.argv[1];',
    'const version = JSON.parse(process.argv[2]);',
    'const nowMs = Number(process.argv[3]);',
    'const todos = new TodoStore(dbPath, () => nowMs);',
    'const leases = new TodoReminderLeases(dbPath, todos, () => nowMs);',
    'try {',
    '  const result = await leases.acquire(version, 30_000);',
    '  process.stdout.write(JSON.stringify(result));',
    '} finally {',
    '  leases.close();',
    '  todos.dispose();',
    '}',
  ].join(' ')
  const { stdout } = await runExecFile(process.execPath, [
    '--no-warnings',
    '--experimental-transform-types',
    '--input-type=module',
    '-e',
    script,
    dbPath,
    JSON.stringify(version),
    String(nowMs),
  ])
  return JSON.parse(stdout) as ReminderLease | null
}

function readStoredLeaseTokens(dbPath: string): string[] {
  const db = openPetCoreDb(dbPath)
  const row = db.withRead(
    tx => tx.prepare("SELECT payload_json FROM pet_leases WHERE lease_key = 'todo-reminder'").get(),
    undefined,
  ) as { readonly payload_json?: string } | undefined
  if (row?.payload_json === undefined) return []
  const parsed = JSON.parse(row.payload_json) as { readonly leases?: ReadonlyArray<{ readonly token?: string }> }
  return (parsed.leases ?? []).flatMap(item => (typeof item.token === 'string' ? [item.token] : []))
}

describe('TodoReminderLeases cross-process lease retention during markReminded', () => {
  it('keeps the lease row in pet_leases while markReminded is in flight in confirm() and blocks a concurrent process from claiming a duplicate lease', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    let now = 1_000
    const todos = new TodoStore(dbPath, () => now)
    const item = await todos.create({ text: '吃晚饭提醒', dueAt: 1_000 })

    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const manager = new TodoReminderLeases(dbPath, {
      list: signal => todos.list(signal),
      markReminded: async (id, updatedAt, last, at, signal, expiresAt) => {
        entered.resolve(undefined)
        await proceed.promise
        return todos.markReminded(id, updatedAt, last, at, signal, expiresAt)
      },
    }, () => now)

    try {
      const lease = await manager.acquire(item, 30_000)
      expect(lease).not.toBeNull()

      now = 2_000
      const pendingConfirm = manager.confirm(lease!)
      await entered.promise

      // Lease MUST still exist in pet_leases while markReminded is in flight.
      expect(readStoredLeaseTokens(dbPath)).toEqual([lease!.token])

      // A second process sharing avenlo-core.sqlite MUST NOT acquire a duplicate lease during this window.
      const rivalLease = await tryAcquireInSecondProcess(
        dbPath,
        { id: item.id, updatedAt: item.updatedAt, lastRemindedAt: null },
        now,
      )
      expect(rivalLease).toBeNull()

      proceed.resolve(undefined)
      expect(await pendingConfirm).toBe(true)

      // After markReminded finishes, the lease row is released and lastRemindedAt is committed.
      expect(readStoredLeaseTokens(dbPath)).toEqual([])
      expect((await todos.list())[0]?.lastRemindedAt).toBe(2_000)
    } finally {
      manager.close()
      todos.dispose()
    }
  })

  it('keeps the lease row in pet_leases while markReminded is in flight in run() and releases it in finally on both success and failure', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    let now = 1_000
    const todos = new TodoStore(dbPath, () => now)
    const item = await todos.create({ text: '喝水提醒', dueAt: 1_000 })

    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    let failNext = false
    const manager = new TodoReminderLeases(dbPath, {
      list: signal => todos.list(signal),
      markReminded: async (id, updatedAt, last, at, signal, expiresAt) => {
        if (failNext) throw new Error('simulated markReminded failure')
        entered.resolve(undefined)
        await proceed.promise
        return todos.markReminded(id, updatedAt, last, at, signal, expiresAt)
      },
    }, () => now)

    try {
      // 1. Failure path still releases the lease in finally so a subsequent process can retry.
      failNext = true
      const leaseFail = await manager.acquire(item, 30_000)
      expect(leaseFail).not.toBeNull()
      await expect(manager.run(leaseFail!, async () => true)).rejects.toThrow('simulated markReminded failure')
      expect(readStoredLeaseTokens(dbPath)).toEqual([])

      // 2. Success path retains the lease in SQLite until after markReminded completes.
      failNext = false
      now = 2_000
      const leaseOk = await manager.acquire(item, 30_000)
      expect(leaseOk).not.toBeNull()

      const pendingRun = manager.run(leaseOk!, async () => true)
      await entered.promise
      expect(readStoredLeaseTokens(dbPath)).toEqual([leaseOk!.token])

      const rivalLease = await tryAcquireInSecondProcess(
        dbPath,
        { id: item.id, updatedAt: item.updatedAt, lastRemindedAt: null },
        now,
      )
      expect(rivalLease).toBeNull()

      proceed.resolve(undefined)
      expect(await pendingRun).toEqual({ displayed: true, confirmed: true })
      expect(readStoredLeaseTokens(dbPath)).toEqual([])
      expect((await todos.list())[0]?.lastRemindedAt).toBe(2_000)
    } finally {
      manager.close()
      todos.dispose()
    }
  })

  it('survives 1ms and multi-second NTP clock rollbacks across release, acquire, validate, confirm, and run without deadlocking', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    let now = 10_000
    const todos = new TodoStore(dbPath, () => now)
    const manager = new TodoReminderLeases(dbPath, todos, () => now)
    const warnCalls: unknown[][] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { warnCalls.push(args) }

    try {
      const itemA = await todos.create({ text: 'NTP 回拨 release/acquire 测试', dueAt: 10_000 })
      const leaseA = await manager.acquire(itemA, 30_000)
      expect(leaseA).not.toBeNull()
      expect(leaseA?.expiresAt).toBe(40_000)

      // 1. 1ms backwards jump: release() MUST succeed and never throw!
      now = 9_999
      expect(await manager.release(leaseA!)).toBe(true)
      expect(readStoredLeaseTokens(dbPath)).toEqual([])

      // 2. Re-acquire during 1ms backwards jump clamps effectiveNow to file.lastNow (10_000) and logs warning
      const leaseClamped = await manager.acquire(itemA, 30_000)
      expect(leaseClamped).not.toBeNull()
      expect(leaseClamped?.expiresAt).toBe(40_000)
      expect(warnCalls.some(args => String(args[0]).includes('moved backwards'))).toBe(true)

      // 3. Multi-second NTP rollback (-5s) mid-flight: validate() and confirm() succeed cleanly!
      now = 5_000
      expect(await manager.validate(leaseClamped!)).toBe(true)
      expect(await manager.confirm(leaseClamped!)).toBe(true)
      expect(readStoredLeaseTokens(dbPath)).toEqual([])
      expect((await todos.list()).find(t => t.id === itemA.id)?.lastRemindedAt).toBe(10_000)

      // 4. NTP rollback mid-flight during run(): display + markReminded succeed and release lease!
      now = 20_000
      const itemB = await todos.create({ text: 'NTP 回拨 run 测试', dueAt: 20_000 })
      const leaseB = await manager.acquire(itemB, 30_000)
      expect(leaseB).not.toBeNull()
      const runOutcome = await manager.run(leaseB!, async () => {
        now = 19_990
        return true
      })
      expect(runOutcome).toEqual({ displayed: true, confirmed: true })
      expect(readStoredLeaseTokens(dbPath)).toEqual([])
      expect((await todos.list()).find(t => t.id === itemB.id)?.lastRemindedAt).toBe(20_000)

      // 5. Non-finite clock still rejects acquire(), while release() never depends on clock!
      now = 30_000
      const itemC = await todos.create({ text: 'NaN 时钟测试', dueAt: 30_000 })
      const leaseC = await manager.acquire(itemC, 30_000)
      expect(leaseC).not.toBeNull()
      now = Number.NaN
      await expect(manager.acquire(itemC, 30_000)).rejects.toThrow(/Invalid reminder lease clock timestamp/iu)
      expect(await manager.release(leaseC!)).toBe(true)
    } finally {
      console.warn = origWarn
      manager.close()
      todos.dispose()
    }
  })
})
