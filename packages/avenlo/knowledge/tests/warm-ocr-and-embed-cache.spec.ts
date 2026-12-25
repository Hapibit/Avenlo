import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as raglitePlugin from '../src/raglite.ts'
import {
  DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES,
  DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS,
  DEFAULT_QUERY_EMBEDDING_MAX_QUERY_CHARS,
  QueryEmbeddingCache,
} from '../src/embedding-cache.ts'
import type { KnowledgeEmbeddingProvider } from '../src/local-embedding.ts'
import {
  createLocalPdfOcr,
  disposeLocalPdfOcrHost,
  PersistentLocalPdfOcrHost,
  type LocalPdfOcrWorkerProcess,
  type LocalPdfOcrWorkerRequest,
} from '../src/local-pdf-ocr.ts'
import { createNodeRagliteEngine } from '../src/raglite/store.ts'

interface FakeOcrWorker extends LocalPdfOcrWorkerProcess {
  readonly id: number
  readonly sent: LocalPdfOcrWorkerRequest[]
  readonly killSignals: Array<NodeJS.Signals | number | undefined>
  readonly spawnArgs: readonly string[]
  readonly spawnEnv: Record<string, string>
  unrefCount: number
  refCount: number
  emitMessage(payload: unknown): void
  emitClose(code?: number | null): void
  emitError(error: Error): void
}

function createFakeWorkerFactory(options: { readonly autoCloseOnKill?: boolean; readonly autoCloseOnShutdown?: boolean } = {}) {
  const autoCloseOnKill = options.autoCloseOnKill ?? true
  const autoCloseOnShutdown = options.autoCloseOnShutdown ?? true
  const workers: FakeOcrWorker[] = []
  let nextId = 1

  const spawnWorker = (
    _workerPath: string,
    args: readonly string[],
    env: Record<string, string>,
  ): LocalPdfOcrWorkerProcess => {
    const emitter = new EventEmitter()
    let closed = false
    const sent: LocalPdfOcrWorkerRequest[] = []
    const killSignals: Array<NodeJS.Signals | number | undefined> = []
    const closeOnce = (code: number | null): void => {
      if (closed) return
      closed = true
      worker.exitCode = code
      queueMicrotask(() => {
        emitter.emit('close', code, null)
      })
    }

    const worker: FakeOcrWorker & { exitCode: number | null; killed: boolean } = {
      id: nextId++,
      sent,
      killSignals,
      spawnArgs: [...args],
      spawnEnv: { ...env },
      unrefCount: 0,
      refCount: 0,
      exitCode: null,
      signalCode: null,
      killed: false,
      on(event, listener) {
        emitter.on(event, listener)
        return worker
      },
      once(event, listener) {
        emitter.once(event, listener)
        return worker
      },
      off(event, listener) {
        emitter.off(event, listener)
        return worker
      },
      send(message, callback) {
        if (closed) {
          callback?.(new Error('IPC channel closed'))
          return false
        }
        sent.push(message)
        callback?.(null)
        if (message.op === 'shutdown' && autoCloseOnShutdown) {
          closeOnce(0)
        }
        return true
      },
      kill(signal) {
        killSignals.push(signal)
        worker.killed = true
        if (autoCloseOnKill) {
          closeOnce(null)
        }
        return true
      },
      unref() {
        worker.unrefCount += 1
      },
      ref() {
        worker.refCount += 1
      },
      emitMessage(payload) {
        emitter.emit('message', payload)
      },
      emitClose(code = 1) {
        closeOnce(code)
      },
      emitError(error) {
        emitter.emit('error', error)
      },
    }
    workers.push(worker)
    return worker
  }

  return { workers, spawnWorker }
}

const configA = {
  runtimeDirectory: resolve(tmpdir(), 'avenlo-warm-ocr-rt-a'),
  modelDirectory: resolve(tmpdir(), 'avenlo-warm-ocr-models-a'),
}

const configB = {
  runtimeDirectory: resolve(tmpdir(), 'avenlo-warm-ocr-rt-b'),
  modelDirectory: resolve(tmpdir(), 'avenlo-warm-ocr-models-b'),
}

const pdfBytes = Uint8Array.of(0x25, 0x50, 0x44, 0x46)

describe('PersistentLocalPdfOcrHost', () => {
  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    await disposeLocalPdfOcrHost()
  })

  it('reuses a single warm persistent worker across sequential and concurrent FIFO OCR jobs', async () => {
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-must-not-leak')
    const factory = createFakeWorkerFactory()
    const host = new PersistentLocalPdfOcrHost({
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      spawnWorker: factory.spawnWorker,
    })
    try {
      const provider = createLocalPdfOcr(configA, host)
      const job1 = provider.recognizePages(pdfBytes, [2, 1])
      const job2 = provider.recognizePages(pdfBytes, [3])

      await vi.waitFor(() => {
        expect(factory.workers).toHaveLength(1)
        expect(factory.workers[0]?.sent).toHaveLength(1)
      })
      const worker = factory.workers[0]!
      expect(worker.spawnArgs).toEqual(['--persistent'])
      expect(worker.spawnEnv.ELECTRON_RUN_AS_NODE).toBe('1')
      expect(worker.spawnEnv.DASHSCOPE_API_KEY).toBeUndefined()

      const req1 = worker.sent[0]
      expect(req1?.op).toBe('recognize')
      if (req1?.op !== 'recognize') throw new Error('expected recognize request')
      expect(req1.pages).toEqual([2, 1])

      // Reply in reverse order; host must restore caller's requested page order.
      worker.emitMessage({
        id: req1.id,
        ok: true,
        pages: [
          { page: 1, text: 'First page text' },
          { page: 2, text: 'Second page text' },
        ],
      })
      await expect(job1).resolves.toEqual([
        { page: 2, text: 'Second page text' },
        { page: 1, text: 'First page text' },
      ])

      // FIFO job 2 runs on the exact same warm worker without respawning.
      await vi.waitFor(() => {
        expect(worker.sent).toHaveLength(2)
      })
      const req2 = worker.sent[1]
      expect(req2?.op).toBe('recognize')
      if (req2?.op !== 'recognize') throw new Error('expected second recognize request')
      expect(req2.id).toBeGreaterThan(req1.id)
      worker.emitMessage({ id: req2.id, ok: true, pages: [{ page: 3, text: 'Third page text' }] })
      await expect(job2).resolves.toEqual([{ page: 3, text: 'Third page text' }])

      expect(factory.workers).toHaveLength(1)
      expect(host.hasWarmWorker).toBe(true)

      // Sequential job 3 still reuses the warm worker.
      const job3 = provider.recognizePages(pdfBytes, [1])
      await vi.waitFor(() => {
        expect(worker.sent).toHaveLength(3)
      })
      const req3 = worker.sent[2]
      if (req3?.op !== 'recognize') throw new Error('expected third recognize request')
      worker.emitMessage({ id: req3.id, ok: true, pages: [{ page: 1, text: 'Cached warm hit' }] })
      await expect(job3).resolves.toEqual([{ page: 1, text: 'Cached warm hit' }])
      expect(factory.workers).toHaveLength(1)
    } finally {
      await host.dispose()
    }
    expect(host.hasWarmWorker).toBe(false)
    expect(factory.workers[0]?.sent.at(-1)).toEqual({ op: 'shutdown' })
  })

  it('recycles the warm worker immediately when runtimeDirectory or modelDirectory changes', async () => {
    const factory = createFakeWorkerFactory()
    const host = new PersistentLocalPdfOcrHost({ spawnWorker: factory.spawnWorker })
    try {
      const p1 = host.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(factory.workers[0]?.sent).toHaveLength(1) })
      const w1 = factory.workers[0]!
      const req1 = w1.sent[0]!
      if (req1.op !== 'recognize') throw new Error('expected recognize')
      w1.emitMessage({ id: req1.id, ok: true, pages: [{ page: 1, text: 'from-a' }] })
      await expect(p1).resolves.toEqual([{ page: 1, text: 'from-a' }])

      // Switching config shuts down worker #1 cleanly and spawns worker #2.
      const p2 = host.recognize(configB, pdfBytes, [1])
      await vi.waitFor(() => { expect(factory.workers).toHaveLength(2) })
      expect(w1.sent.at(-1)).toEqual({ op: 'shutdown' })

      const w2 = factory.workers[1]!
      await vi.waitFor(() => { expect(w2.sent).toHaveLength(1) })
      const req2 = w2.sent[0]!
      if (req2.op !== 'recognize') throw new Error('expected recognize')
      expect(req2.runtimeDirectory).toBe(configB.runtimeDirectory)
      expect(req2.modelDirectory).toBe(configB.modelDirectory)
      w2.emitMessage({ id: req2.id, ok: true, pages: [{ page: 1, text: 'from-b' }] })
      await expect(p2).resolves.toEqual([{ page: 1, text: 'from-b' }])
    } finally {
      await host.dispose()
    }
  })

  it('recycles on active abort, timeout, and unexpected crash while keeping queued abort isolated', async () => {
    const factory = createFakeWorkerFactory()
    const host = new PersistentLocalPdfOcrHost({
      requestTimeoutMs: 1_000,
      idleTimeoutMs: 5_000,
      spawnWorker: factory.spawnWorker,
    })
    try {
      // 1. Active abort kills worker #1; queued waiter abort does not disturb worker #2.
      const activeCtrl = new AbortController()
      const queuedCtrl = new AbortController()
      const activeJob = host.recognize(configA, pdfBytes, [1], activeCtrl.signal)
      const cancelledQueued = host.recognize(configA, pdfBytes, [2], queuedCtrl.signal)
      const survivingQueued = host.recognize(configA, pdfBytes, [3])

      await vi.waitFor(() => { expect(factory.workers).toHaveLength(1) })
      const queuedReason = new Error('queued caller left')
      queuedCtrl.abort(queuedReason)
      await expect(cancelledQueued).rejects.toBe(queuedReason)
      expect(factory.workers[0]?.killSignals).toEqual([])

      const activeReason = new Error('active caller cancelled')
      activeCtrl.abort(activeReason)
      await expect(activeJob).rejects.toBe(activeReason)
      expect(factory.workers[0]?.killSignals).toEqual(['SIGKILL'])

      const stringAbortCtrl = new AbortController()
      const stringAbortedQueued = host.recognize(configA, pdfBytes, [2], stringAbortCtrl.signal)
      stringAbortCtrl.abort('queued string abort')
      await expect(stringAbortedQueued).rejects.toSatisfy(
        (err: unknown) => err instanceof Error && err.name === 'AbortError' && err.message === 'queued string abort',
      )

      // Surviving queued job spawns worker #2 cleanly.
      await vi.waitFor(() => {
        expect(factory.workers).toHaveLength(2)
        expect(factory.workers[1]?.sent).toHaveLength(1)
      })
      const w2 = factory.workers[1]!
      const req2 = w2.sent[0]!
      if (req2.op !== 'recognize') throw new Error('expected recognize')
      w2.emitMessage({ id: req2.id, ok: true, pages: [{ page: 3, text: 'after-abort' }] })
      await expect(survivingQueued).resolves.toEqual([{ page: 3, text: 'after-abort' }])

      // 2. Crash during active request rejects and spawns worker #3 on next request.
      const crashedJob = host.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(w2.sent).toHaveLength(2) })
      w2.emitClose(137)
      await expect(crashedJob).rejects.toThrow('Local PDF OCR failed.')

      // 3. Per-request timeout kills worker #3 and spawns worker #4 on next request.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const timedOutJob = host.recognize(configA, pdfBytes, [1])
      const timedOutExpectation = expect(timedOutJob).rejects.toThrow('Local PDF OCR timed out.')
      await vi.waitFor(() => { expect(factory.workers).toHaveLength(3) })
      const w3 = factory.workers[2]!
      await vi.advanceTimersByTimeAsync(1_000)
      await timedOutExpectation
      expect(w3.killSignals).toEqual(['SIGKILL'])

      // 4. Idle timer shuts down idle warm worker #4 cleanly and unrefs while idle.
      const job4 = host.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => {
        expect(factory.workers).toHaveLength(4)
        expect(factory.workers[3]?.sent).toHaveLength(1)
      })
      const w4 = factory.workers[3]!
      const req4 = w4.sent[0]!
      if (req4.op !== 'recognize') throw new Error('expected recognize')
      w4.emitMessage({ id: req4.id, ok: true, pages: [{ page: 1, text: 'warm-again' }] })
      await expect(job4).resolves.toEqual([{ page: 1, text: 'warm-again' }])
      await vi.waitFor(() => { expect(w4.unrefCount).toBeGreaterThanOrEqual(1) })
      expect(host.hasWarmWorker).toBe(true)

      await vi.advanceTimersByTimeAsync(5_000)
      expect(w4.sent.at(-1)).toEqual({ op: 'shutdown' })
      expect(host.hasWarmWorker).toBe(false)
    } finally {
      vi.useRealTimers()
      await host.dispose()
    }
  })

  it('supports real persistent worker shutdown and legacy diagnose IPC in assets/local-pdf-ocr.mjs', async () => {
    const workerScript = fileURLToPath(new URL('../assets/local-pdf-ocr.mjs', import.meta.url))
    const missingDir = join(tmpdir(), 'avenlo-missing-ocr-diag-check')

    // Verify persistent worker accepts `{ op: 'shutdown' }` and exits 0 cleanly.
    const persistentChild = spawn(process.execPath, [workerScript, '--persistent'], {
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      persistentChild.once('error', rejectExit)
      persistentChild.once('close', (code) => { resolveExit(code) })
      persistentChild.send({ op: 'shutdown' })
    })
    expect(exitCode).toBe(0)

    // Verify legacy one-shot `{ kind: 'diagnose', ... }` remains 100% compatible.
    const diagChild = spawn(process.execPath, [workerScript], {
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
    const diagOutcome = await new Promise<{ readonly code: number | null; readonly reply: unknown }>((resolveDiag, rejectDiag) => {
      let reply: unknown
      diagChild.once('error', rejectDiag)
      diagChild.on('message', (msg: unknown) => { reply = msg })
      diagChild.once('close', (code) => { resolveDiag({ code, reply }) })
      diagChild.send({ kind: 'diagnose', runtimeDirectory: missingDir, modelDirectory: missingDir })
    })
    expect(diagOutcome.code).toBe(0)
    expect(diagOutcome.reply).toMatchObject({ ready: false, failureReason: 'runtime_missing' })
  })

  it('prevents orphan spawns and rejects queued/new calls when disposed during config-switch shutdown', async () => {
    const factory = createFakeWorkerFactory({ autoCloseOnShutdown: false })
    const host = new PersistentLocalPdfOcrHost({
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      spawnWorker: factory.spawnWorker,
    })

    // Warm up worker #1 with configA.
    const job1 = host.recognize(configA, pdfBytes, [1])
    await vi.waitFor(() => { expect(factory.workers[0]?.sent).toHaveLength(1) })
    const w1 = factory.workers[0]!
    const req1 = w1.sent[0]!
    if (req1.op !== 'recognize') throw new Error('expected recognize')
    w1.emitMessage({ id: req1.id, ok: true, pages: [{ page: 1, text: 'warm-a' }] })
    await expect(job1).resolves.toEqual([{ page: 1, text: 'warm-a' }])

    // Start config-switch job (configB) plus a queued waiter; w1 does not close yet.
    const switchingJob = host.recognize(configB, pdfBytes, [1])
    const queuedJob = host.recognize(configB, pdfBytes, [2])
    await vi.waitFor(() => { expect(w1.sent.at(-1)).toEqual({ op: 'shutdown' }) })
    expect(factory.workers).toHaveLength(1)

    // Dispose concurrently during the config-switch shutdown await window.
    let dispose1Done = false
    let dispose2Done = false
    const dispose1 = host.dispose().then(() => { dispose1Done = true })
    const dispose2 = host.dispose().then(() => { dispose2Done = true })

    await expect(switchingJob).rejects.toThrow('Local PDF OCR host disposed.')
    await expect(queuedJob).rejects.toThrow('Local PDF OCR host disposed.')
    await expect(host.recognize(configA, pdfBytes, [1])).rejects.toThrow('Local PDF OCR host disposed.')
    await expect(host.recognize(configA, pdfBytes, [])).rejects.toThrow('Local PDF OCR host disposed.')

    // Neither dispose() may return before w1's tracked config-switch shutdown actually closes.
    await Promise.resolve()
    await Promise.resolve()
    expect(dispose1Done).toBe(false)
    expect(dispose2Done).toBe(false)
    expect(factory.workers).toHaveLength(1)

    // Release w1 close -> dispose settles and NO post-dispose orphan worker #2 is ever spawned.
    w1.emitClose(0)
    await Promise.all([dispose1, dispose2])
    await Promise.resolve()
    expect(dispose1Done).toBe(true)
    expect(dispose2Done).toBe(true)
    expect(factory.workers).toHaveLength(1)
    expect(host.hasWarmWorker).toBe(false)
  })

  it('honors caller abort immediately during config-switch shutdown without spawning a replacement worker', async () => {
    const factory = createFakeWorkerFactory({ autoCloseOnShutdown: false })
    const host = new PersistentLocalPdfOcrHost({
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      spawnWorker: factory.spawnWorker,
    })
    try {
      const job1 = host.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(factory.workers[0]?.sent).toHaveLength(1) })
      const w1 = factory.workers[0]!
      const req1 = w1.sent[0]!
      if (req1.op !== 'recognize') throw new Error('expected recognize')
      w1.emitMessage({ id: req1.id, ok: true, pages: [{ page: 1, text: 'from-a' }] })
      await expect(job1).resolves.toEqual([{ page: 1, text: 'from-a' }])

      const ctrl = new AbortController()
      const switchingJob = host.recognize(configB, pdfBytes, [1], ctrl.signal)
      await vi.waitFor(() => { expect(w1.sent.at(-1)).toEqual({ op: 'shutdown' }) })
      expect(factory.workers).toHaveLength(1)

      // Abort while w1 is still closing: caller must reject immediately without waiting for w1.
      const reason = new Error('aborted during config switch')
      ctrl.abort(reason)
      await expect(switchingJob).rejects.toBe(reason)

      // Finish w1 shutdown and verify no replacement worker was spawned for the aborted request.
      w1.emitClose(0)
      await Promise.resolve()
      await Promise.resolve()
      expect(factory.workers).toHaveLength(1)
      expect(host.hasWarmWorker).toBe(false)

      // A subsequent valid request still spawns worker #2 cleanly.
      const followUp = host.recognize(configB, pdfBytes, [1])
      await vi.waitFor(() => {
        expect(factory.workers).toHaveLength(2)
        expect(factory.workers[1]?.sent).toHaveLength(1)
      })
      const w2 = factory.workers[1]!
      const req2 = w2.sent[0]!
      if (req2.op !== 'recognize') throw new Error('expected recognize')
      w2.emitMessage({ id: req2.id, ok: true, pages: [{ page: 1, text: 'from-b-recovered' }] })
      await expect(followUp).resolves.toEqual([{ page: 1, text: 'from-b-recovered' }])

      const disposePromise = host.dispose()
      await vi.waitFor(() => { expect(w2.sent.at(-1)).toEqual({ op: 'shutdown' }) })
      w2.emitClose(0)
      await disposePromise
    } finally {
      await host.dispose()
    }
  })

  it('wires disposeLocalPdfOcrHost into raglite plugin teardown cleanly', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(raglitePlugin, {}).await()
    } finally {
      await ctx.fiber.dispose()
    }
    await expect(disposeLocalPdfOcrHost()).resolves.toBeUndefined()
    // Default host must lazily re-instantiate after disposal (e.g., plugin remount).
    await expect(createLocalPdfOcr(configA).recognizePages(pdfBytes, [])).resolves.toEqual([])
  })
})

describe('QueryEmbeddingCache and knowledge store query caching', () => {
  it('caches repeated queries with 0 upstream calls, skips >8192-char queries, and returns defensive copies', async () => {
    expect(DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES).toBe(256)
    expect(DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS).toBe(10 * 60_000)
    expect(DEFAULT_QUERY_EMBEDDING_MAX_QUERY_CHARS).toBe(8_192)

    let calls = 0
    const cache = new QueryEmbeddingCache()
    const fetcher = async () => {
      calls += 1
      return [0.6, 0.8]
    }

    const first = await cache.getOrFetch('model-a', 'hello world', fetcher)
    const second = await cache.getOrFetch('model-a', 'hello world', fetcher)
    expect(calls).toBe(1)
    expect(first).toHaveLength(2)
    expect(second).toEqual(first)

    // Mutating a returned copy must not corrupt cached Float32Array.
    if (first !== undefined) {
      ;(first as number[])[0] = -999
    }
    const third = await cache.getOrFetch('model-a', 'hello world', fetcher)
    expect(third?.[0]).toBeCloseTo(0.6, 5)
    expect(calls).toBe(1)

    // Different modelKey is a separate namespace.
    await cache.getOrFetch('model-b', 'hello world', fetcher)
    expect(calls).toBe(2)

    // Oversized queries (> 8192 chars) always bypass caching.
    const oversized = 'x'.repeat(8_193)
    await cache.getOrFetch('model-a', oversized, fetcher)
    await cache.getOrFetch('model-a', oversized, fetcher)
    expect(calls).toBe(4)
  })

  it('coalesces concurrent identical fetches and strictly isolates per-caller AbortSignals', async () => {
    const cache = new QueryEmbeddingCache()
    let upstreamCalls = 0
    let lastSignal: AbortSignal | undefined
    let release!: (vec: number[]) => void

    const fetcher = (signal: AbortSignal): Promise<number[]> => {
      upstreamCalls += 1
      lastSignal = signal
      return new Promise<number[]>((resolveVec) => { release = resolveVec })
    }

    const ctrlA = new AbortController()
    const ctrlB = new AbortController()
    const reqA = cache.getOrFetch('m1', 'shared query', fetcher, ctrlA.signal)
    const reqB = cache.getOrFetch('m1', 'shared query', fetcher, ctrlB.signal)
    expect(upstreamCalls).toBe(1)
    expect(cache.inFlightCount).toBe(1)

    // Aborting caller A rejects only A; underlying fetch stays alive for B.
    const reasonA = new Error('caller A cancelled')
    ctrlA.abort(reasonA)
    await expect(reqA).rejects.toBe(reasonA)
    expect(lastSignal?.aborted).toBe(false)

    release([0.25, 0.75])
    const vecB = await reqB
    expect(vecB?.[0]).toBeCloseTo(0.25, 5)
    expect(vecB?.[1]).toBeCloseTo(0.75, 5)
    expect(cache.size).toBe(1)
    expect(cache.inFlightCount).toBe(0)

    // Now test aborting ALL waiters: underlying fetch signal must abort and nothing is cached.
    let secondSignal: AbortSignal | undefined
    let releaseSecond!: (vec: number[]) => void
    const fetcher2 = (signal: AbortSignal): Promise<number[]> => {
      upstreamCalls += 1
      secondSignal = signal
      return new Promise<number[]>((resolveVec) => { releaseSecond = resolveVec })
    }
    const ctrlC = new AbortController()
    const ctrlD = new AbortController()
    const reqC = cache.getOrFetch('m1', 'abort-all', fetcher2, ctrlC.signal)
    const reqD = cache.getOrFetch('m1', 'abort-all', fetcher2, ctrlD.signal)
    expect(upstreamCalls).toBe(2)

    ctrlC.abort(new Error('c aborted'))
    await expect(reqC).rejects.toThrow('c aborted')
    expect(secondSignal?.aborted).toBe(false)

    ctrlD.abort(new Error('d aborted'))
    await expect(reqD).rejects.toThrow('d aborted')
    expect(secondSignal?.aborted).toBe(true)
    expect(cache.inFlightCount).toBe(0)

    // Even if the ignored upstream resolves late, it must NOT populate the cache.
    releaseSecond([1, 0])
    await Promise.resolve()
    const fresh = await cache.getOrFetch('m1', 'abort-all', async () => {
      upstreamCalls += 1
      return [0, 1]
    })
    expect(upstreamCalls).toBe(3)
    expect(fresh).toEqual([0, 1])

    const stringCtrl = new AbortController()
    const oversizedReq = cache.getOrFetch(
      'm1',
      'z'.repeat(8_193),
      () => new Promise<number[]>(() => {}),
      stringCtrl.signal,
    )
    stringCtrl.abort('cache string abort')
    await expect(oversizedReq).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && err.name === 'AbortError' && err.message === 'cache string abort',
    )
  })

  it('enforces TTL expiration, LRU eviction order, and never caches failures or invalid vectors', async () => {
    let now = 1_000
    let calls = 0
    const cache = new QueryEmbeddingCache({
      maxEntries: 2,
      ttlMs: 5_000,
      now: () => now,
    })

    // Fill 2 entries: q1, q2
    await cache.getOrFetch('m', 'q1', async () => { calls += 1; return [1, 0] })
    await cache.getOrFetch('m', 'q2', async () => { calls += 1; return [0, 1] })
    expect(calls).toBe(2)

    // Touch q1 so q2 becomes least-recently-used.
    await cache.getOrFetch('m', 'q1', async () => { calls += 1; return [1, 0] })
    expect(calls).toBe(2)

    // Insert q3 -> evicts q2, keeps q1 & q3.
    await cache.getOrFetch('m', 'q3', async () => { calls += 1; return [0.5, 0.5] })
    expect(cache.size).toBe(2)
    await cache.getOrFetch('m', 'q1', async () => { calls += 1; return [1, 0] })
    expect(calls).toBe(3)
    await cache.getOrFetch('m', 'q2', async () => { calls += 1; return [0, 1] })
    expect(calls).toBe(4)

    // Advance past TTL -> entry expires and re-fetches.
    now += 5_001
    await cache.getOrFetch('m', 'q2', async () => { calls += 1; return [0, 1] })
    expect(calls).toBe(5)

    // Failures and invalid vectors are NEVER cached.
    await expect(cache.getOrFetch('m', 'err', async () => { throw new Error('upstream 500') })).rejects.toThrow('upstream 500')
    await expect(cache.getOrFetch('m', 'zero', async () => [0, 0])).resolves.toBeUndefined()
    await expect(cache.getOrFetch('m', 'nan', async () => [Number.NaN, 1])).resolves.toBeUndefined()
    await expect(cache.getOrFetch('m', 'empty', async () => [])).resolves.toBeUndefined()
    await expect(cache.getOrFetch('m', 'undef', async () => undefined)).resolves.toBeUndefined()

    const recovered = await cache.getOrFetch('m', 'err', async () => [0.8, 0.6])
    expect(recovered?.[0]).toBeCloseTo(0.8, 5)
  })

  it('caches and coalesces query embeddings in RAGLite engine, clearing on model switch or close', async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-qcache-stores-')))
    const ragliteDir = join(temp, 'raglite')
    await mkdir(ragliteDir, { recursive: true })
    vi.stubEnv('DSH_HOME', join(temp, 'home'))

    let activeModel = 'embed-v1'
    const ragliteQueries: string[] = []
    let releaseRaglite!: () => void
    let gateNextRaglite = false
    const ragliteProvider = (): KnowledgeEmbeddingProvider => ({
      modelKey: activeModel,
      async embed(texts) {
        if (texts.length === 1 && texts[0] !== 'alpha guideline body') {
          ragliteQueries.push(texts[0]!)
          if (gateNextRaglite) {
            gateNextRaglite = false
            await new Promise<void>((r) => { releaseRaglite = r })
          }
        }
        return texts.map(() => [1, 0])
      },
    })
    const engine = createNodeRagliteEngine(ragliteDir, ragliteProvider)

    try {
      // 1. RAGLite engine: repeat + concurrent coalescing + model switch invalidation.
      const rev = { path: 'guide.md', sha256: 'a'.repeat(64) }
      await engine.replaceWithMode?.({
        ...rev,
        format: 'text',
        chunks: [{ text: 'alpha guideline body', startLine: 1, endLine: 1 }],
      })

      gateNextRaglite = true
      const [r1, r2] = await Promise.all([
        engine.searchWithMode?.('alpha lookup', [rev], 3),
        (async () => {
          await vi.waitFor(() => { expect(ragliteQueries).toHaveLength(1) })
          const p = engine.searchWithMode?.('alpha lookup', [rev], 3)
          releaseRaglite()
          return p
        })(),
      ])
      expect(r1?.hits.length).toBeGreaterThan(0)
      expect(r2?.hits.length).toBeGreaterThan(0)
      expect(ragliteQueries).toEqual(['alpha lookup'])

      // Third repeat hits LRU cache with 0 upstream calls.
      await engine.searchWithMode?.('alpha lookup', [rev], 3)
      expect(ragliteQueries).toEqual(['alpha lookup'])

      // Model switch clears cache and triggers a fresh embed call.
      activeModel = 'embed-v2'
      await engine.searchWithMode?.('alpha lookup', [rev], 3)
      expect(ragliteQueries).toEqual(['alpha lookup', 'alpha lookup'])

    } finally {
      await engine.close?.()
      vi.unstubAllEnvs()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('keeps error listener attached through SIGKILL in handleWorkerError until close fires so secondary errors never crash Host', async () => {
    const emitter = new EventEmitter()
    let killCount = 0
    const fakeProc: LocalPdfOcrWorkerProcess = {
      on(event, listener) { emitter.on(event, listener); return fakeProc },
      once(event, listener) { emitter.once(event, listener); return fakeProc },
      off(event, listener) { emitter.off(event, listener); return fakeProc },
      send(_message, callback) { callback?.(null); return true },
      kill() {
        killCount += 1
        // Emit a synchronous secondary error DURING kill('SIGKILL') — would throw uncaught if error listener was detached early!
        emitter.emit('error', new Error('EPIPE during SIGKILL'))
        return true
      },
      unref() {},
      ref() {},
    }

    const host = new PersistentLocalPdfOcrHost({
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      spawnWorker: () => fakeProc,
    })

    try {
      const pending = host.recognize(configA, pdfBytes, [1])
      await Promise.resolve()

      // Primary worker error triggers handleWorkerError -> kill('SIGKILL') -> synchronous secondary 'error'
      expect(() => { emitter.emit('error', new Error('primary IPC error')) }).not.toThrow()
      expect(killCount).toBe(1)
      await expect(pending).rejects.toThrow('Local PDF OCR failed.')

      // Subsequent async error BEFORE 'close' MUST ALSO be swallowed cleanly without uncaught EventEmitter throw
      expect(emitter.listenerCount('error')).toBe(1)
      expect(() => { emitter.emit('error', new Error('late async teardown error')) }).not.toThrow()
      expect(killCount).toBe(1)

      // Once 'close' fires, the error listener is detached cleanly (0 leak)
      emitter.emit('close', null, 'SIGKILL')
      expect(emitter.listenerCount('error')).toBe(0)
    } finally {
      await host.dispose()
    }
  })

  it('waits for OS close in dispose() after handleWorkerError (with immediate ESRCH exit and bounded 2s fallback)', async () => {
    // 1. dispose() must NOT resolve before OS 'close' fires after handleWorkerError
    const factory = createFakeWorkerFactory({ autoCloseOnKill: false })
    const host = new PersistentLocalPdfOcrHost({
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      spawnWorker: factory.spawnWorker,
    })
    const pending = host.recognize(configA, pdfBytes, [1])
    await vi.waitFor(() => { expect(factory.workers).toHaveLength(1) })
    const worker = factory.workers[0]!
    worker.emitError(new Error('IPC broken pipe'))
    await expect(pending).rejects.toThrow('Local PDF OCR failed.')
    expect(worker.killSignals).toEqual(['SIGKILL'])

    let disposed = false
    const disposePromise = host.dispose().then(() => { disposed = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(disposed).toBe(false)

    worker.emitClose(null)
    await disposePromise
    expect(disposed).toBe(true)

    // 2. When kill() throws ESRCH (process already gone), dispose() resolves immediately without waiting for close
    const esrchEmitter = new EventEmitter()
    const esrchProc: LocalPdfOcrWorkerProcess = {
      on(event, listener) { esrchEmitter.on(event, listener); return esrchProc },
      once(event, listener) { esrchEmitter.once(event, listener); return esrchProc },
      off(event, listener) { esrchEmitter.off(event, listener); return esrchProc },
      send(_msg, cb) { cb?.(null); return true },
      kill() { throw Object.assign(new Error('No such process'), { code: 'ESRCH' }) },
      unref() {},
      ref() {},
    }
    const esrchHost = new PersistentLocalPdfOcrHost({ spawnWorker: () => esrchProc })
    const esrchJob = esrchHost.recognize(configA, pdfBytes, [1])
    await Promise.resolve()
    esrchEmitter.emit('error', new Error('spawn failed'))
    await expect(esrchJob).rejects.toThrow('Local PDF OCR failed.')
    await expect(esrchHost.dispose()).resolves.toBeUndefined()

    // 3. Bounded 2000ms fallback resolves dispose() cleanly if OS 'close' never arrives
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const stuckFactory = createFakeWorkerFactory({ autoCloseOnKill: false })
      const stuckHost = new PersistentLocalPdfOcrHost({ spawnWorker: stuckFactory.spawnWorker })
      const stuckJob = stuckHost.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(stuckFactory.workers).toHaveLength(1) })
      stuckFactory.workers[0]!.emitError(new Error('hung child'))
      await expect(stuckJob).rejects.toThrow('Local PDF OCR failed.')

      let stuckDisposed = false
      const stuckDispose = stuckHost.dispose().then(() => { stuckDisposed = true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(stuckDisposed).toBe(false)
      await vi.advanceTimersByTimeAsync(500)
      await stuckDispose
      expect(stuckDisposed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-refs armed errorCloseFallbackTimer inside dispose() while keeping it unref() outside dispose()', async () => {
    const capturedFallbackTimers: ReturnType<typeof setTimeout>[] = []
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: (...args: unknown[]) => void,
      timeout?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(handler, timeout, ...args)
      if (timeout === 2_000) capturedFallbackTimers.push(handle)
      return handle
    }) as typeof setTimeout)

    try {
      // 1. Error before dispose(): timer starts unref()'d so idle workers don't pin normal exit, then dispose() calls .ref()!
      const factory = createFakeWorkerFactory({ autoCloseOnKill: false })
      const host = new PersistentLocalPdfOcrHost({
        idleTimeoutMs: 60_000,
        requestTimeoutMs: 5_000,
        spawnWorker: factory.spawnWorker,
      })
      const job = host.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(factory.workers).toHaveLength(1) })
      const worker = factory.workers[0]!
      worker.emitError(new Error('hung child before dispose'))
      await expect(job).rejects.toThrow('Local PDF OCR failed.')

      expect(capturedFallbackTimers).toHaveLength(1)
      const preDisposeTimer = capturedFallbackTimers[0]!
      expect(preDisposeTimer.hasRef()).toBe(false)

      const disposePromise = host.dispose()
      expect(preDisposeTimer.hasRef()).toBe(true)
      worker.emitClose(null)
      await disposePromise

      // 2. Error triggered while dispose() is already active stays ref()'d immediately
      const factory2 = createFakeWorkerFactory({ autoCloseOnKill: false })
      const host2 = new PersistentLocalPdfOcrHost({
        idleTimeoutMs: 60_000,
        requestTimeoutMs: 5_000,
        spawnWorker: factory2.spawnWorker,
      })
      const job2 = host2.recognize(configA, pdfBytes, [1])
      await vi.waitFor(() => { expect(factory2.workers).toHaveLength(1) })
      const worker2 = factory2.workers[0]!
      const disposePromise2 = host2.dispose()
      worker2.emitError(new Error('error during dispose'))
      await expect(job2).rejects.toThrow('Local PDF OCR host disposed.')
      expect(capturedFallbackTimers).toHaveLength(2)
      expect(capturedFallbackTimers[1]!.hasRef()).toBe(true)
      worker2.emitClose(null)
      await disposePromise2
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })
})
