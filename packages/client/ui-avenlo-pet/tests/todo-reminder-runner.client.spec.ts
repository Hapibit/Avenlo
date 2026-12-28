import { expect, it } from 'vitest'
import { TodoReminderRunner } from '../src/client/todo-reminder-runner.ts'
import type { TodoRecord } from '@deepseek-ai/dsh-avenlo-pet/types'

const item: TodoRecord = { id: 'a', text: '测试', dueAt: 1000, done: false, createdAt: 0, updatedAt: 1, completedAt: null, lastRemindedAt: null }

function fixture() {
  let marks = 0, duration = 0
  const todos = { list: async () => [item], markReminded: async () => { marks++; return true } }
  const options = { todos, now: () => 1000, selectSpeaker: async () => 'fish', display: async (_id: string, _text: string, ms: number, _signal: AbortSignal) => { duration = ms; return true } }
  return { options, marks: () => marks, duration: () => duration }
}

it('confirmation precedes CAS and voice failure preserves displayed status', async () => {
  const f = fixture(), events: string[] = []
  const runner = new TodoReminderRunner({ ...f.options, display: async (...args) => { events.push('display'); return f.options.display(...args) }, todos: { ...f.options.todos, markReminded: async () => { events.push('mark'); return true } }, voice: async () => { events.push('voice'); throw new Error('speaker failed') } })
  expect(await runner.tick()).toEqual({ status: 'displayed', voice: 'failed' })
  expect(events).toEqual(['display', 'mark', 'voice'])
  expect(f.duration()).toBe(10000)
  runner.dispose()
})

it('unavailable, unconfirmed and stale never count as displayed', async () => {
  const f = fixture()
  expect((await new TodoReminderRunner({ ...f.options, selectSpeaker: async () => null }).tick()).status).toBe('unavailable')
  expect((await new TodoReminderRunner({ ...f.options, display: async () => false }).tick()).status).toBe('display-unconfirmed')
  expect(f.marks()).toBe(0)
  expect((await new TodoReminderRunner({ ...f.options, todos: { ...f.options.todos, markReminded: async () => false } }).tick()).status).toBe('stale')
})

it('single flight, stop and late acknowledgement never mark', async () => {
  const f = fixture(); let release!: (value: boolean) => void
  let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve })
  const runner = new TodoReminderRunner({
    ...f.options,
    display: () => { entered(); return new Promise((resolve) => { release = resolve }) },
  })
  const first = runner.tick(); await ready
  expect((await runner.tick()).status).toBe('busy')
  runner.stop(); expect((await first).status).toBe('cancelled')
  expect((await runner.tick()).status).toBe('busy')
  release(true); await new Promise(resolve => setImmediate(resolve))
  expect(f.marks()).toBe(0)
  runner.dispose(); expect((await runner.tick()).status).toBe('cancelled')
})

it('timeout rejects late confirmation without marking', async () => {
  const f = fixture(); let release!: (value: boolean) => void
  const runner = new TodoReminderRunner({ ...f.options, timeoutMs: 10, display: () => new Promise((resolve) => { release = resolve }) })
  expect((await runner.tick()).status).toBe('cancelled')
  expect((await runner.tick()).status).toBe('busy')
  release(true); await new Promise(resolve => setImmediate(resolve))
  expect(f.marks()).toBe(0); runner.dispose()
})

it('stopping pending voice reports already displayed and does not retry its confirmation', async () => {
  const f = fixture(); let release!: (value: 'played') => void, entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const runner = new TodoReminderRunner({
    ...f.options,
    voice: () => { entered(); return new Promise((resolve) => { release = resolve }) },
  })
  const result = runner.tick(); await ready
  runner.stop()
  expect(await result).toEqual({ status: 'displayed', voice: 'failed' })
  expect(f.marks()).toBe(1)
  release('played'); await new Promise(resolve => setImmediate(resolve))
  runner.dispose()
})

it('uses one time snapshot and only prepares a selected due item', async () => {
  let now = 99_999, calls = 0, cleanups = 0
  const todo = { ...item, dueAt: 100_000 }
  const runner = new TodoReminderRunner({ now: () => { calls++; return now },
    todos: { list: async () => { now = 100_000; return [todo] }, markReminded: async () => true },
    selectSpeaker: async () => 'fish', prepare: async (_item, snapshot) => { expect(snapshot).toBe(100_000); return true },
    cleanup: () => { cleanups++ }, display: async () => false })
  expect((await runner.tick()).status).toBe('idle')
  expect(calls).toBe(1); expect(cleanups).toBe(0)
  expect((await runner.tick()).status).toBe('display-unconfirmed')
  expect(calls).toBe(2); expect(cleanups).toBe(1)
  runner.dispose()
})

it('cleans up a failed preparation and a thrown display', async () => {
  const f = fixture(); let count = 0
  const unavailable = new TodoReminderRunner({ ...f.options, prepare: async () => false, cleanup: () => { count++ } })
  expect((await unavailable.tick()).status).toBe('unavailable')
  const failed = new TodoReminderRunner({ ...f.options, prepare: async () => true, cleanup: () => { count++ }, display: async () => { throw new Error('display failed') } })
  await expect(failed.tick()).rejects.toThrow(/display failed/)
  expect(count).toBe(2)
  unavailable.dispose(); failed.dispose()
})
