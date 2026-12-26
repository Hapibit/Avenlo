import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface FakeChild extends EventEmitter {
  killed: boolean
  kill: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
}

let activeChild: FakeChild | undefined

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        killed: false,
        kill: vi.fn(() => {
          child.killed = true
          return true
        }),
        send: vi.fn((_msg: unknown, cb?: (err: Error | null) => void) => {
          cb?.(null)
          return true
        }),
      })
      activeChild = child
      return child
    }),
  }
})

const { createLocalPdfOcr, inspectLocalPdfOcr } = await import('../src/local-pdf-ocr.ts')

const OK_ITEMS = [
  { name: 'mupdf', status: 'ok', actual: '1.28.0' },
  { name: 'ppu-paddle-ocr', status: 'ok', actual: '6.4.0' },
  { name: 'onnxruntime-node', status: 'ok', actual: '1.31.1' },
  { name: 'onnxruntime-common', status: 'ok', actual: '1.31.1' },
  { name: 'ppu-ocv', status: 'ok', actual: '4.0.0' },
  { name: '@napi-rs/canvas', status: 'ok', actual: '1.0.6' },
  { name: '@techstark/opencv-js', status: 'ok', actual: '5.0.0-release.1' },
  { name: 'ppocrv5_det.onnx', status: 'ok', actual: '4826518' },
  { name: 'ppocrv5_rec.onnx', status: 'ok', actual: '16534782' },
  { name: 'ppocrv5_dict.txt', status: 'ok', actual: '74013' },
  { name: 'PaddleOcrService', status: 'ok', actual: 'cpu' },
]

describe('inspectLocalPdfOcr timeout-vs-exit race', () => {
  afterEach(() => {
    vi.useRealTimers()
    activeChild = undefined
  })

  it('prefers valid code=0 inspection report over same-tick timedOut race', async () => {
    vi.useFakeTimers()
    const promise = inspectLocalPdfOcr({
      runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
      modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
    })

    expect(activeChild).toBeDefined()
    activeChild?.emit('message', { ready: true, items: OK_ITEMS })
    // Simulate timer firing on the same tick just before `close(0)` arrives.
    vi.advanceTimersByTime(5_000)
    expect(activeChild?.kill).toHaveBeenCalledWith('SIGKILL')
    activeChild?.emit('close', 0)

    const result = await promise
    expect(result.ready).toBe(true)
    expect(result.failureReason).toBeUndefined()
    expect(result.items).toHaveLength(11)
    expect(result.items.every(item => item.status === 'ok')).toBe(true)
  })

  it('still reports timeout when timedOut fires without a valid code=0 report', async () => {
    vi.useFakeTimers()
    const promise = inspectLocalPdfOcr({
      runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
      modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
    })

    expect(activeChild).toBeDefined()
    vi.advanceTimersByTime(5_000)
    activeChild?.emit('close', null)

    const result = await promise
    expect(result.ready).toBe(false)
    expect(result.failureReason).toBe('timeout')
  })

  it('settles inspectLocalPdfOcr immediately on spawn error even if close never fires', async () => {
    const promise = inspectLocalPdfOcr({
      runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
      modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
    })
    expect(activeChild).toBeDefined()
    activeChild?.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))

    const result = await promise
    expect(result.ready).toBe(false)
    expect(result.failureReason).toBe('subprocess_crashed')
  })

  it('settles createLocalPdfOcr.recognizePages immediately on spawn error even if close never fires', async () => {
    const provider = createLocalPdfOcr({
      runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
      modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
    })
    const promise = provider.recognizePages(new Uint8Array([1, 2, 3, 4]), [1])
    expect(activeChild).toBeDefined()
    activeChild?.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))

    await expect(promise).rejects.toThrow('Local PDF OCR failed.')
  })

  it.each(['ESRCH', 'EPERM'] as const)(
    'ignores %s from child.kill during inspectLocalPdfOcr abort, timeout, and spawn error cleanup without throwing synchronously',
    async (killCode) => {
      const makeKillError = () => Object.assign(new Error(`kill ${killCode}`), { code: killCode })

      // 1. Abort cleanup
      const controller = new AbortController()
      const abortPromise = inspectLocalPdfOcr({
        runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
        modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
      }, controller.signal)
      expect(activeChild).toBeDefined()
      activeChild?.kill.mockImplementation(() => { throw makeKillError() })
      expect(() => { controller.abort(new DOMException('cancelled', 'AbortError')) }).not.toThrow()
      activeChild?.emit('close', null)
      await expect(abortPromise).rejects.toThrow(/Abort|cancelled/iu)

      // 2. Timeout cleanup
      vi.useFakeTimers()
      const timeoutPromise = inspectLocalPdfOcr({
        runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
        modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
      })
      expect(activeChild).toBeDefined()
      activeChild?.kill.mockImplementation(() => { throw makeKillError() })
      expect(() => { vi.advanceTimersByTime(5_000) }).not.toThrow()
      activeChild?.emit('close', null)
      await expect(timeoutPromise).resolves.toMatchObject({ ready: false, failureReason: 'timeout' })
      vi.useRealTimers()

      // 3. Spawn error cleanup
      const errorPromise = inspectLocalPdfOcr({
        runtimeDirectory: resolve(process.cwd(), 'mock-ocr-runtime'),
        modelDirectory: resolve(process.cwd(), 'mock-ocr-models'),
      })
      expect(activeChild).toBeDefined()
      activeChild?.kill.mockImplementation(() => { throw makeKillError() })
      expect(() => {
        activeChild?.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      }).not.toThrow()
      await expect(errorPromise).resolves.toMatchObject({ ready: false, failureReason: 'subprocess_crashed' })
    },
  )
})
