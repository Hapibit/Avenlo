import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { TodoStore } from '../src/todo-store.ts'
import { TodoReminderLeases, type ReminderLease } from '../src/todo-reminder-lease.ts'

void test('cross-process lease has one owner; cancellation releases without confirmation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    const file = join(dir, 'todos.json'), locks = join(dir, 'leases.json'), todos = new TodoStore(file, () => 1000)
    const item = await todos.create({ text: '测试', dueAt: 1000 })
    const script = `import { TodoStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-store.ts')).href)}; import { TodoReminderLeases } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/todo-reminder-lease.ts')).href)}; const t=new TodoStore(process.argv[1]); const l=new TodoReminderLeases(process.argv[2],t,()=>1000); const result=await l.acquire(JSON.parse(process.argv[3]),30000); process.stdout.write(JSON.stringify(result));`
    const child = () => new Promise<string>((resolve, reject) => {
      const processChild = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, file, locks, JSON.stringify({ id: item.id, updatedAt: item.updatedAt, lastRemindedAt: null })], { stdio: ['ignore', 'pipe', 'pipe'] })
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
    const manager = new TodoReminderLeases(locks, todos, () => 1000), lease = leases.find(Boolean)
    assert.ok(lease, 'Expected a winning reminder lease')
    const controller = new AbortController()
    await assert.rejects(manager.run(lease, async () => { controller.abort(new Error('cancelled')); return true }, controller.signal), /cancelled/)
    assert.equal((await todos.list())[0]?.lastRemindedAt, null)
    assert.ok(await manager.acquire(item, 30000))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

void test('lease checks current version, expiry, corrupted data and clock regression', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    let now = 1000
    const file = join(dir, 'todos.json'), path = join(dir, 'leases.json'), todos = new TodoStore(file, () => now)
    const item = await todos.create({ text: '测试', dueAt: 1000 }), manager = new TodoReminderLeases(path, todos, () => now)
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
    await assert.rejects(manager.acquire(changed, 100), /backwards/)
    const bad = '{corrupt'; await writeFile(path, bad); now = 1300
    await assert.rejects(manager.acquire(changed, 100))
    assert.equal(await readFile(path, 'utf8'), bad)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

void test('confirmation is fenced by lease and updates the original todo exactly once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-reminder-lease-'))
  try {
    let now = 1000
    const todos = new TodoStore(join(dir, 'todos.json'), () => now), manager = new TodoReminderLeases(join(dir, 'leases.json'), todos, () => now)
    const item = await todos.create({ text: '测试', dueAt: now }), lease = await manager.acquire(item, 10000)
    assert.ok(lease); assert.equal(await manager.validate(lease), true)
    now = 2000
    const result = await Promise.all([manager.confirm(lease), manager.confirm(lease)])
    assert.deepEqual(result.sort(), [false, true])
    assert.equal((await todos.list())[0]?.lastRemindedAt, 2000)
    assert.equal(await manager.acquire(item, 1000), null)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

void test('lease expires while waiting for todo read and cannot confirm', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-lease-expiry-'))
  try {
    let now = 1000, block = false, resume!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve }), ready = new Promise<void>((resolve) => { entered = resolve })
    const todo = { id: 'one', text: 'x', dueAt: 1000, done: false, createdAt: 0, updatedAt: 1, completedAt: null, lastRemindedAt: null }
    let marks = 0
    const manager = new TodoReminderLeases(join(dir, 'lease.json'), { list: async () => { if (block) { entered(); await gate } return [todo] }, markReminded: async () => { marks++; return true } }, () => now)
    const lease = await manager.acquire(todo, 100); assert.ok(lease)
    block = true; now = 1099
    const pending = manager.confirm(lease); await ready; now = 1200; resume()
    assert.equal(await pending, false); assert.equal(marks, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
