/**
 * Regression suite for `ResidentSqliteWorker` protocol hardening, bounded `dispose()` timeout,
 * and Windows path-casing key unification.
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface FakeWorkerInstance {
  readonly posted: unknown[]
  terminated: boolean
  unrefCount: number
  refCount: number
  emit(event: string, ...args: unknown[]): boolean
}

const workerMockState = vi.hoisted(() => {
  type PostHandler = (worker: FakeWorkerInstance, message: unknown) => void
  const instances: FakeWorkerInstance[] = []
  let onPostMessage: PostHandler = () => {}

  return {
    instances,
    getHandler: (): PostHandler => onPostMessage,
    setHandler(handler: PostHandler): void { onPostMessage = handler },
    reset(): void {
      instances.length = 0
      onPostMessage = () => {}
    },
  }
})

vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeWorkerThread extends EventEmitter implements FakeWorkerInstance {
    readonly posted: unknown[] = []
    terminated = false
    unrefCount = 0
    refCount = 0

    constructor(_url: unknown, _options?: unknown) {
      super()
      workerMockState.instances.push(this)
    }

    postMessage(message: unknown): void {
      this.posted.push(message)
      workerMockState.getHandler()(this, message)
    }

    terminate(): Promise<number> {
      this.terminated = true
      queueMicrotask(() => { this.emit('exit', 0) })
      return Promise.resolve(0)
    }

    ref(): void { this.refCount += 1 }
    unref(): void { this.unrefCount += 1 }
  }
  return { Worker: FakeWorkerThread }
})

import {
  activeKnowledgeWorkerCount,
  disposeAllKnowledgeWorkers,
  disposeKnowledgeWorker,
  runSqliteWorkerTask,
} from '../src/shared/sqlite-worker.ts'

describe('sqlite-worker protocol hardening, bounded dispose timeout, and Windows key normalization', () => {
  afterEach(async () => {
    vi.useRealTimers()
    await disposeAllKnowledgeWorkers()
    workerMockState.reset()
  })

  it('rejects inflight task immediately on malformed or mismatched-id worker reply and recovers on next task', async () => {
    const dbPath = join(tmpdir(), 'avenlo-sqlite-worker-proto', 'idx.sqlite')
    let step = 0
    workerMockState.setHandler((worker, raw) => {
      if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'close') {
        worker.emit('exit', 0)
        return
      }
      step += 1
      if (step === 1) {
        // Malformed reply envelope -> must reject instead of hanging inflight
        queueMicrotask(() => { worker.emit('message', { garbage: 'invalid-envelope' }) })
      } else if (step === 2) {
        // Valid shape but mismatched task id -> must reject instead of hanging inflight
        queueMicrotask(() => { worker.emit('message', { type: 'result', id: 999_999, ok: true, value: null }) })
      } else if (typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'number') {
        const id = raw.id
        queueMicrotask(() => { worker.emit('message', { type: 'result', id, ok: true, value: { hits: [], retrievalMode: 'lexical' } }) })
      }
    })

    const searchPayload = {
      kind: 'raglite-search' as const,
      request: { dbPath, query: 'hello', active: [], limit: 3 },
    }

    await expect(runSqliteWorkerTask(dbPath, searchPayload)).rejects.toThrow(/无法识别/u)
    expect(workerMockState.instances[0]?.terminated).toBe(true)

    await expect(runSqliteWorkerTask(dbPath, searchPayload)).rejects.toThrow(/序号不匹配/u)
    expect(workerMockState.instances[1]?.terminated).toBe(true)

    // Subsequent task spawns a clean fresh worker and resolves cleanly
    await expect(runSqliteWorkerTask(dbPath, searchPayload)).resolves.toEqual({ hits: [], retrievalMode: 'lexical' })
    expect(workerMockState.instances).toHaveLength(3)
    expect(workerMockState.instances[2]?.terminated).toBe(false)
  })

  it('bounds disposeKnowledgeWorker queue wait with a timeout and force-terminates hung workers', async () => {
    vi.useFakeTimers()
    const dbPath = join(tmpdir(), 'avenlo-sqlite-worker-hung', 'idx.sqlite')
    // Worker never responds to task or close messages
    workerMockState.setHandler(() => {})

    const hungTask = runSqliteWorkerTask(dbPath, {
      kind: 'raglite-search',
      request: { dbPath, query: 'stuck', active: [], limit: 3 },
    })
    // Wait a microtask so the task posts to the fake worker
    await Promise.resolve()
    await Promise.resolve()
    expect(workerMockState.instances).toHaveLength(1)

    let disposeSettled = false
    const disposePromise = disposeKnowledgeWorker(dbPath).then(() => { disposeSettled = true })
    const hungAssertion = expect(hungTask).rejects.toThrow(/超时|退出|释放/u)

    // Advance past WORKER_DISPOSE_QUEUE_TIMEOUT_MS (2_000ms) -> must reject hung task, terminate thread, and resolve dispose
    await vi.advanceTimersByTimeAsync(2_100)
    await disposePromise
    await hungAssertion
    expect(disposeSettled).toBe(true)
    expect(workerMockState.instances[0]?.terminated).toBe(true)
    expect(activeKnowledgeWorkerCount()).toBe(0)
  })

  it('reuses one resident worker across differing Windows path casings and disposes cleanly from flipped casing', async () => {
    const upperPath = join(tmpdir(), 'AvenloWorkerCaseDir', 'RagLite.SQLITE')
    const lowerPath = process.platform === 'win32'
      ? join(tmpdir().toLowerCase(), 'avenloworkercasedir', 'raglite.sqlite')
      : upperPath

    workerMockState.setHandler((worker, raw) => {
      if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'close') {
        queueMicrotask(() => { worker.emit('exit', 0) })
        return
      }
      if (typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'number') {
        const id = raw.id
        queueMicrotask(() => { worker.emit('message', { type: 'result', id, ok: true, value: { hits: [], retrievalMode: 'lexical' } }) })
      }
    })

    await runSqliteWorkerTask(upperPath, {
      kind: 'raglite-search',
      request: { dbPath: upperPath, query: 'a', active: [], limit: 1 },
    })
    await runSqliteWorkerTask(lowerPath, {
      kind: 'raglite-search',
      request: { dbPath: lowerPath, query: 'b', active: [], limit: 1 },
    })
    expect(workerMockState.instances).toHaveLength(1)
    expect(activeKnowledgeWorkerCount()).toBe(1)

    await disposeKnowledgeWorker(lowerPath)
    expect(activeKnowledgeWorkerCount()).toBe(0)
  })
})
