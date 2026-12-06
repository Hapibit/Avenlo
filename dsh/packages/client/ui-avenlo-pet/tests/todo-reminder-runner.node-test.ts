import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { TodoReminderRunner } from '../src/client/todo-reminder-runner.ts'
import type { TodoRecord } from '@deepseek-ai/dsh-avenlo-pet/types'
const item: TodoRecord = { id: 'a', text: '测试', dueAt: 1000, done: false, createdAt: 0, updatedAt: 1, completedAt: null, lastRemindedAt: null }
function fixture() {
  let marks = 0, duration = 0
  const todos = { list: async () => [item], markReminded: async () => { marks++; return true } }
  const options = { todos, now: () => 1000, selectSpeaker: async () => 'fish', display: async (_id: string, _text: string, ms: number, _signal: AbortSignal) => { duration = ms; return true } }
  return { options, marks: () => marks, duration: () => duration }
}
void test('confirmation precedes CAS and voice failure preserves displayed status', async () => {
  const f = fixture(), events: string[] = []
  const runner = new TodoReminderRunner({ ...f.options, display: async (...args) => { events.push('display'); return f.options.display(...args) }, todos: { ...f.options.todos, markReminded: async () => { events.push('mark'); return true } }, voice: async () => { events.push('voice'); throw new Error('speaker failed') } })
  assert.deepEqual(await runner.tick(), { status: 'displayed', voice: 'failed' })
  assert.deepEqual(events, ['display', 'mark', 'voice'])
  assert.equal(f.duration(), 10000)
  runner.dispose()
})
void test('unavailable, unconfirmed and stale never count as displayed', async () => {
  const f = fixture()
  assert.equal((await new TodoReminderRunner({ ...f.options, selectSpeaker: async () => null }).tick()).status, 'unavailable')
  assert.equal((await new TodoReminderRunner({ ...f.options, display: async () => false }).tick()).status, 'display-unconfirmed')
  assert.equal(f.marks(), 0)
  assert.equal((await new TodoReminderRunner({ ...f.options, todos: { ...f.options.todos, markReminded: async () => false } }).tick()).status, 'stale')
})
void test('single flight, stop and late acknowledgement never mark', async () => {
  const f = fixture(); let release!: (value: boolean) => void
  let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve })
  const runner = new TodoReminderRunner({
    ...f.options,
    display: () => { entered(); return new Promise((resolve) => { release = resolve }) },
  })
  const first = runner.tick(); await ready
  assert.equal((await runner.tick()).status, 'busy')
  runner.stop(); assert.equal((await first).status, 'cancelled')
  assert.equal((await runner.tick()).status, 'busy')
  release(true); await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.marks(), 0)
  runner.dispose(); assert.equal((await runner.tick()).status, 'cancelled')
})
void test('timeout rejects late confirmation without marking', async () => {
  const f = fixture(); let release!: (value: boolean) => void
  const runner = new TodoReminderRunner({ ...f.options, timeoutMs: 10, display: () => new Promise((resolve) => { release = resolve }) })
  assert.equal((await runner.tick()).status, 'cancelled')
  assert.equal((await runner.tick()).status, 'busy')
  release(true); await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.marks(), 0); runner.dispose()
})
void test('stopping pending voice reports already displayed and does not retry its confirmation', async () => {
  const f = fixture(); let release!: (value: 'played') => void, entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const runner = new TodoReminderRunner({
    ...f.options,
    voice: () => { entered(); return new Promise((resolve) => { release = resolve }) },
  })
  const result = runner.tick(); await ready
  runner.stop()
  assert.deepEqual(await result, { status: 'displayed', voice: 'failed' })
  assert.equal(f.marks(), 1)
  release('played'); await new Promise(resolve => setImmediate(resolve))
  runner.dispose()
})

void test('uses one time snapshot and only prepares a selected due item', async () => {
  let now = 99_999, calls = 0, cleanups = 0
  const todo = { ...item, dueAt: 100_000 }
  const runner = new TodoReminderRunner({ now: () => { calls++; return now },
    todos: { list: async () => { now = 100_000; return [todo] }, markReminded: async () => true },
    selectSpeaker: async () => 'fish', prepare: async (_item, snapshot) => { assert.equal(snapshot, 100_000); return true },
    cleanup: () => { cleanups++ }, display: async () => false })
  assert.equal((await runner.tick()).status, 'idle')
  assert.equal(calls, 1); assert.equal(cleanups, 0)
  assert.equal((await runner.tick()).status, 'display-unconfirmed')
  assert.equal(calls, 2); assert.equal(cleanups, 1)
  runner.dispose()
})

void test('cleans up a failed preparation and a thrown display', async () => {
  const f = fixture(); let count = 0
  const unavailable = new TodoReminderRunner({ ...f.options, prepare: async () => false, cleanup: () => { count++ } })
  assert.equal((await unavailable.tick()).status, 'unavailable')
  const failed = new TodoReminderRunner({ ...f.options, prepare: async () => true, cleanup: () => { count++ }, display: async () => { throw new Error('display failed') } })
  await assert.rejects(failed.tick(), /display failed/)
  assert.equal(count, 2)
  unavailable.dispose(); failed.dispose()
})
