import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { TodoStore } from '../src/todo-store.ts'
import { TodoReminderLeases, type ReminderLease } from '../src/todo-reminder-lease.ts'

void test('cross-process lease has one owner; cancellation releases without confirmation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    const dbPath = join(dir, 'avenlo-core.sqlite'), todos = new TodoStore(dbPath, () => 1000)
    const item = await todos.create({ text: '测试', dueAt: 1000 })
    const script = `import { TodoStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-store.ts')).href)}; import { TodoReminderLeases } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-reminder-lease.ts')).href)}; const t=new TodoStore(process.argv[1]); const l=new TodoReminderLeases(process.argv[1],t,()=>1000); try { const result=await l.acquire(JSON.parse(process.argv[2]),30000); process.stdout.write(JSON.stringify(result)); } finally { l.close(); t.dispose(); }`
    const child = () => new Promise<string>((resolve, reject) => {
      const processChild = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, dbPath, JSON.stringify({ id: item.id, updatedAt: item.updatedAt, lastRemindedAt: null })], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = '', error = ''
      processChild.stdout.setEncoding('utf8').on('data', (data: string) => { output += data })
      processChild.stderr.setEncoding('utf8').on('data', (data: string) => { error += data })
      processChild.on('error', reject)
      processChild.on('close', (code) => {
        if (code === 0) resolve(output)
        else reject(new Error(error))
      })
    })
    const results = await Promise.all([child(), child()])
    const leases = results.map(result => JSON.parse(result) as ReminderLease | null)
    assert.equal(leases.filter(Boolean).length, 1)
    const manager = new TodoReminderLeases(dbPath, todos, () => 1000), lease = leases.find(Boolean)
    assert.ok(lease, 'Expected a winning reminder lease')
    const controller = new AbortController()
    await assert.rejects(manager.run(lease, async () => { controller.abort(new Error('cancelled')); return true }, controller.signal), /cancelled/)
    assert.equal((await todos.list())[0]?.lastRemindedAt, null)
    assert.ok(await manager.acquire(item, 30000))
    manager.close(); todos.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('lease checks current version, expiry, corrupted data and clock regression', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    let now = 1000
    const dbPath = join(dir, 'avenlo-core.sqlite'), todos = new TodoStore(dbPath, () => now)
    const item = await todos.create({ text: '测试', dueAt: 1000 }), manager = new TodoReminderLeases(dbPath, todos, () => now)
    const lease = await manager.acquire(item, 100); assert.ok(lease)
    const changed = await todos.update(item.id, { text: '更新' }, item.updatedAt); assert.ok(changed)
    let called = false
    assert.deepEqual(await manager.run(lease, async () => { called = true; return true }), { displayed: false, confirmed: false })
    assert.equal(called, false)
    now = 1100
    const fresh = await manager.acquire(changed, 100); assert.ok(fresh)
    now = 1200
    assert.deepEqual(await manager.run(fresh, async () => true), { displayed: false, confirmed: false })
    now = 1199
    // Clock rollback by 1ms clamps to file.lastNow instead of permanently deadlocking!
    const clamped = await manager.acquire(changed, 100)
    assert.ok(clamped)
    assert.equal(clamped.expiresAt, 1300)
    assert.equal(await manager.release(clamped), true)
    // Non-finite clock still rejects acquire()
    now = Number.NaN
    await assert.rejects(manager.acquire(changed, 100), /clock/iu)
    const bad = '{corrupt'
    const db = openPetCoreDb(dbPath)
    db.withImmediateTx((tx) => {
      tx.prepare(
        `INSERT INTO pet_leases (lease_key, token, expires_at, payload_json)
         VALUES ('todo-reminder', 'corrupt', 9999, ?)
         ON CONFLICT(lease_key) DO UPDATE SET payload_json = excluded.payload_json`,
      ).run(bad)
    })
    now = 1300
    await assert.rejects(manager.acquire(changed, 100))
    const persisted = db.withRead(
      tx => tx.prepare("SELECT payload_json FROM pet_leases WHERE lease_key = 'todo-reminder'").get(),
      undefined,
    ) as { payload_json?: string } | undefined
    assert.equal(persisted?.payload_json, bad)
    manager.close(); todos.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('confirmation is fenced by lease and updates the original todo exactly once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    let now = 1000
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const todos = new TodoStore(dbPath, () => now), manager = new TodoReminderLeases(dbPath, todos, () => now)
    const item = await todos.create({ text: '测试', dueAt: now }), lease = await manager.acquire(item, 10000)
    assert.ok(lease); assert.equal(await manager.validate(lease), true)
    now = 2000
    const result = await Promise.all([manager.confirm(lease), manager.confirm(lease)])
    assert.deepEqual(result.sort(), [false, true])
    assert.equal((await todos.list())[0]?.lastRemindedAt, 2000)
    assert.equal(await manager.acquire(item, 1000), null)
    manager.close(); todos.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('lease expires while waiting for todo read and cannot confirm', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-lease-expiry-'))
  try {
    let now = 1000, block = false, resume!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve }), ready = new Promise<void>((resolve) => { entered = resolve })
    const todo = { id: 'one', text: 'x', dueAt: 1000, done: false, createdAt: 0, updatedAt: 1, completedAt: null, lastRemindedAt: null }
    let marks = 0
    const manager = new TodoReminderLeases(join(dir, 'avenlo-core.sqlite'), { list: async () => { if (block) { entered(); await gate } return [todo] }, markReminded: async () => { marks++; return true } }, () => now)
    const lease = await manager.acquire(todo, 100); assert.ok(lease)
    block = true; now = 1099
    const pending = manager.confirm(lease); await ready; now = 1200; resume()
    assert.equal(await pending, false); assert.equal(marks, 0)
    manager.close()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('retains lease in pet_leases until markReminded finishes so a concurrent process cannot claim a duplicate reminder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-lease-inflight-'))
  try {
    const dbPath = join(dir, 'avenlo-core.sqlite'), todos = new TodoStore(dbPath, () => 1000)
    const item = await todos.create({ text: '防重提醒', dueAt: 1000 })
    assert.ok(item)
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    const manager = new TodoReminderLeases(dbPath, {
      list: signal => todos.list(signal),
      markReminded: async (id, updatedAt, last, at, signal, expiresAt) => {
        entered.resolve(undefined)
        await release.promise
        return todos.markReminded(id, updatedAt, last, at, signal, expiresAt)
      },
    }, () => 1000)
    const lease = await manager.acquire(item, 30000)
    assert.ok(lease)
    const pending = manager.confirm(lease)
    await entered.promise

    const script = `import { TodoStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-store.ts')).href)}; import { TodoReminderLeases } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-reminder-lease.ts')).href)}; const t=new TodoStore(process.argv[1],()=>1000); const l=new TodoReminderLeases(process.argv[1],t,()=>1000); try { const result=await l.acquire(JSON.parse(process.argv[2]),30000); process.stdout.write(JSON.stringify(result)); } finally { l.close(); t.dispose(); }`
    const rivalRaw = await new Promise<string>((resolve, reject) => {
      const proc = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, dbPath, JSON.stringify({ id: item.id, updatedAt: item.updatedAt, lastRemindedAt: null })], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = ''
      proc.stdout.setEncoding('utf8').on('data', (d: string) => { out += d })
      proc.stderr.setEncoding('utf8').on('data', (d: string) => { err += d })
      proc.on('error', reject)
      proc.on('close', (code) => {
        if (code === 0) resolve(out)
        else reject(new Error(err))
      })
    })
    assert.equal(JSON.parse(rivalRaw), null)

    release.resolve(undefined)
    assert.equal(await pending, true)
    assert.equal((await todos.list())[0]?.lastRemindedAt, 1000)
    manager.close(); todos.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})
