import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import { TodoStore } from '../src/todo-store.ts'

void test('concurrent stores preserve edits cleanly in avenlo-core.sqlite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-test-'))
  try {
    const file = join(dir, 'avenlo-core.sqlite'), now = 1_000_000
    const a = new TodoStore(file, () => now), b = new TodoStore(file, () => now)
    const [first, second] = await Promise.all([a.create({ text: ' one ', dueAt: now }), b.create({ text: 'two', dueAt: null })])
    assert.equal((await a.list()).length, 2)
    assert.equal(first.text, 'one')
    await b.update(first.id, { done: true }, first.updatedAt)
    assert.equal((await a.list()).find(x => x.id === first.id)?.completedAt, now)
    assert.equal(await a.remove(second.id, second.updatedAt), 1)
    assert.equal((await a.list()).length, 1)
    a.dispose(); b.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('reminder confirmation rejects stale changes, concurrent duplicates and cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-cas-'))
  try {
    const file = join(dir, 'avenlo-core.sqlite'), a = new TodoStore(file, () => 1000), b = new TodoStore(file, () => 1000)
    const todo = await a.create({ text: '待办', dueAt: 1000 })
    const edited = await b.update(todo.id, { dueAt: 2000 }, todo.updatedAt)
    assert.ok(edited)
    assert.notEqual(edited.updatedAt, todo.updatedAt)
    assert.equal(await a.markReminded(todo.id, todo.updatedAt, null, 2000), false)
    const results = await Promise.all([
      a.markReminded(todo.id, edited.updatedAt, null, 2000),
      b.markReminded(todo.id, edited.updatedAt, null, 2000),
    ])
    assert.deepEqual(results.sort(), [false, true])
    assert.equal(await a.markReminded(todo.id, edited.updatedAt, 2000, 2000), false)
    const aborted = new AbortController(); aborted.abort(new Error('cancelled'))
    await assert.rejects(a.markReminded(todo.id, edited.updatedAt, 2000, 3000, aborted.signal), /cancelled/)
    assert.equal((await a.list())[0]?.lastRemindedAt, 2000)
    const done = await b.update(todo.id, { done: true }, edited.updatedAt)
    assert.ok(done)
    assert.equal(await a.markReminded(todo.id, done.updatedAt, 2000, 3000), false)
    assert.equal(await a.markReminded('missing', 0, null, 3000), false)
    a.dispose(); b.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('retains a reminder receipt when editing text with the same due date', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-reminder-edit-'))
  try {
    const store = new TodoStore(join(dir, 'avenlo-core.sqlite'), () => 1000)
    const todo = await store.create({ text: '原待办', dueAt: 3000 })
    assert.equal(await store.markReminded(todo.id, todo.updatedAt, null, 2000), true)
    const edited = await store.update(todo.id, { text: '修改标题', dueAt: 3000, done: false }, todo.updatedAt)
    assert.equal(edited?.lastRemindedAt, 2000)
    assert.ok(edited)
    assert.equal((await store.update(todo.id, { dueAt: 4000 }, edited.updatedAt))?.lastRemindedAt, null)
    store.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('two hosts cannot save or delete using a stale view', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-stale-'))
  try {
    const file = join(dir, 'avenlo-core.sqlite'), a = new TodoStore(file, () => 1000), b = new TodoStore(file, () => 1000)
    const item = await a.create({ text: '初稿', dueAt: null }), stale = (await b.list())[0]!
    const changed = await a.update(item.id, { text: '新内容' }, item.updatedAt)
    await assert.rejects(b.update(stale.id, { text: stale.text, dueAt: 2000 }, stale.updatedAt), /变化/)
    await assert.rejects(b.remove(stale.id, stale.updatedAt), /变化/)
    assert.equal((await b.list())[0]?.text, '新内容')
    assert.ok(changed); assert.equal(await b.remove(item.id, changed.updatedAt), 1)
    a.dispose(); b.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('reminder CAS rejects expired timestamp atomically inside sqlite tx', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-expiry-'))
  try {
    let now = 1000
    const file = join(dir, 'avenlo-core.sqlite'), store = new TodoStore(file, () => now)
    const item = await store.create({ text: '测试', dueAt: 1000 })
    now = 1100
    assert.equal(await store.markReminded(item.id, item.updatedAt, null, 1000, undefined, 1100), false)
    assert.equal((await store.list())[0]?.lastRemindedAt, null)
    store.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

void test('two independent processes reject stale edit and deletion against the same sqlite db', async () => {
  const { spawn } = await import('node:child_process'), { pathToFileURL } = await import('node:url')
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-todo-process-'))
  try {
    const file = join(dir, 'avenlo-core.sqlite'), store = new TodoStore(file, () => 1000)
    const item = await store.create({ text: '初稿', dueAt: null })
    const module = pathToFileURL(join(import.meta.dirname, '../src/todo-store.ts')).href
    const script = `import {TodoStore} from ${JSON.stringify(module)}; const s=new TodoStore(process.argv[1],()=>1000); const v=JSON.parse(process.argv[2]); try { if(process.argv[3]==='update') await s.update(v.id,{text:process.argv[4]},v.updatedAt); else await s.remove(v.id,v.updatedAt); process.stdout.write('saved') } catch(e) { process.stdout.write('conflict') } finally { s.dispose() }`
    const invoke = (action: string, text = '') => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, file, JSON.stringify(item), action, text], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = '', error = ''
      child.stdout.setEncoding('utf8').on('data', (data: string) => { output += data })
      child.stderr.setEncoding('utf8').on('data', (data: string) => { error += data })
      child.on('error', reject); child.on('close', (code) => {
        if (code === 0) resolve(output)
        else reject(new Error(error))
      })
    })
    assert.equal(await invoke('update', '新内容'), 'saved')
    assert.equal(await invoke('update', '旧内容'), 'conflict')
    assert.equal(await invoke('remove'), 'conflict')
    assert.equal((await store.list())[0]?.text, '新内容')
    store.dispose()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})
