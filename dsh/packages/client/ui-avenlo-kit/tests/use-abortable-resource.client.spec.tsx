// @vitest-environment jsdom
/** Concurrency, abort, stale-generation, and state tests for {@link useAbortableResource}. */
import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAbortableResource, type AbortableResourceResult } from '../src/client/useAbortableResource.ts'

afterEach(cleanup)

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useAbortableResource', () => {
  it('loads data on mount, supports optimistic setData, and handles dependency reloads', async () => {
    const first = createDeferred<string>()
    const second = createDeferred<string>()
    const third = createDeferred<string>()
    const signals: AbortSignal[] = []
    const onSuccess = vi.fn()
    let currentRef!: AbortableResourceResult<string>

    function Harness({ query }: { readonly query: string }) {
      const resource = useAbortableResource(
        (signal) => {
          signals.push(signal)
          if (query === 'first') return first.promise
          return query === 'second' ? second.promise : third.promise
        },
        [query],
        { initialData: 'init', onSuccess },
      )
      currentRef = resource
      return (
        <div>
          <span data-testid="data">{resource.data}</span>
          <span data-testid="loading">{String(resource.loading)}</span>
        </div>
      )
    }

    const { rerender } = render(<Harness query="first" />)
    expect(screen.getByTestId('data').textContent).toBe('init')
    expect(screen.getByTestId('loading').textContent).toBe('true')
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)

    await act(async () => {
      first.resolve('one')
      await first.promise
    })
    expect(screen.getByTestId('data').textContent).toBe('one')
    expect(screen.getByTestId('loading').textContent).toBe('false')
    expect(onSuccess).toHaveBeenCalledWith('one')

    act(() => {
      currentRef.setData(previous => `${previous}!`)
    })
    expect(screen.getByTestId('data').textContent).toBe('one!')

    rerender(<Harness query="second" />)
    expect(signals).toHaveLength(2)
    expect(screen.getByTestId('loading').textContent).toBe('true')

    rerender(<Harness query="third" />)
    expect(signals).toHaveLength(3)
    expect(signals[1]?.aborted).toBe(true)

    await act(async () => {
      third.resolve('three')
      await third.promise
    })
    expect(screen.getByTestId('data').textContent).toBe('three')
    expect(screen.getByTestId('loading').textContent).toBe('false')
  })

  it('drops stale resolutions and rejections via monotonic generation counter even when loader ignores AbortSignal', async () => {
    const slowFirst = createDeferred<string>()
    const fastSecond = createDeferred<string>()
    const slowFailure = createDeferred<string>()
    const fastThird = createDeferred<string>()
    const calls = [slowFirst, fastSecond, slowFailure, fastThird]
    let index = 0
    let api!: AbortableResourceResult<string | undefined>
    const onError = vi.fn()

    function Harness() {
      const resource = useAbortableResource(
        () => {
          const next = calls[index]
          index += 1
          return next!.promise
        },
        undefined,
        { onError },
      )
      api = resource
      return <span data-testid="val">{resource.data ?? 'none'}</span>
    }

    render(<Harness />)
    expect(screen.getByTestId('val').textContent).toBe('none')

    act(() => {
      api.refresh()
    })

    await act(async () => {
      fastSecond.resolve('fresh')
      await fastSecond.promise
    })
    expect(screen.getByTestId('val').textContent).toBe('fresh')

    await act(async () => {
      slowFirst.resolve('stale')
      await slowFirst.promise
    })
    expect(screen.getByTestId('val').textContent).toBe('fresh')

    act(() => {
      api.refresh()
    })
    act(() => {
      api.refresh()
    })
    await act(async () => {
      fastThird.resolve('newest')
      await fastThird.promise
    })
    await act(async () => {
      slowFailure.reject(new Error('stale boom'))
      await slowFailure.promise.catch(() => {})
    })
    expect(screen.getByTestId('val').textContent).toBe('newest')
    expect(api.error).toBeNull()
    expect(onError).not.toHaveBeenCalled()
  })

  it('normalizes async and synchronous errors and supports clearError and abort', async () => {
    let mode: 'error' | 'string' | 'number' | 'obj' | 'nonStringMsg' | 'unknown' | 'sync' = 'error'
    const onError = vi.fn()
    let api!: AbortableResourceResult<string | undefined>

    function Harness() {
      const resource = useAbortableResource<string>(
        () => {
          if (mode === 'sync') throw new Error('sync boom')
          if (mode === 'string') return Promise.resolve().then(() => { throw 'string boom' })
          if (mode === 'number') return Promise.resolve().then(() => { throw 404 })
          if (mode === 'obj') return Promise.resolve().then(() => { throw { message: 'structured boom' } })
          if (mode === 'nonStringMsg') return Promise.resolve().then(() => { throw { message: 123 } })
          if (mode === 'unknown') return Promise.resolve().then(() => { throw { code: 'E_FAIL' } })
          return Promise.reject(new Error('async boom'))
        },
        [],
        { immediate: false, onError },
      )
      api = resource
      return null
    }

    render(<Harness />)
    expect(api.loading).toBe(false)

    for (const [nextMode, expectedMessage] of [
      ['error', 'async boom'],
      ['string', 'string boom'],
      ['number', '404'],
      ['obj', 'structured boom'],
      ['nonStringMsg', 'Request failed'],
      ['unknown', 'Request failed'],
      ['sync', 'sync boom'],
    ] as const) {
      mode = nextMode
      await act(async () => {
        api.refresh()
        await new Promise((resolve) => {
          setTimeout(resolve, 0)
        })
      })
      expect(api.error).toBeInstanceOf(Error)
      expect(api.error?.message).toBe(expectedMessage)
      expect(api.loading).toBe(false)
    }
    expect(onError).toHaveBeenCalledTimes(7)

    act(() => {
      api.clearError()
    })
    expect(api.error).toBeNull()
  })

  it('respects enabled=false, resetOnDisable, manual abort, and unmount cancellation', async () => {
    const pending = createDeferred<string>()
    const unmountedPending = createDeferred<string>()
    let activeDeferred = pending
    let capturedSignal: AbortSignal | undefined
    let api!: AbortableResourceResult<string>

    function Harness({
      enabled,
      resetOnDisable = false,
    }: {
      readonly enabled: boolean
      readonly resetOnDisable?: boolean
    }) {
      const resource = useAbortableResource(
        (signal) => {
          capturedSignal = signal
          return activeDeferred.promise
        },
        [],
        { enabled, initialData: 'default', resetOnDisable },
      )
      api = resource
      return <span data-testid="state">{`${resource.data}:${String(resource.loading)}`}</span>
    }

    const view = render(<Harness enabled={false} />)
    expect(screen.getByTestId('state').textContent).toBe('default:false')
    expect(capturedSignal).toBeUndefined()

    act(() => {
      api.refresh()
    })
    expect(capturedSignal).toBeUndefined()

    view.rerender(<Harness enabled />)
    expect(screen.getByTestId('state').textContent).toBe('default:true')
    expect(capturedSignal?.aborted).toBe(false)

    act(() => {
      api.abort()
    })
    expect(capturedSignal?.aborted).toBe(true)
    expect(screen.getByTestId('state').textContent).toBe('default:false')

    activeDeferred = createDeferred<string>()
    act(() => {
      api.refresh()
    })
    await act(async () => {
      activeDeferred.resolve('loaded')
      await activeDeferred.promise
    })
    expect(screen.getByTestId('state').textContent).toBe('loaded:false')

    view.rerender(<Harness enabled={false} resetOnDisable />)
    expect(screen.getByTestId('state').textContent).toBe('default:false')

    activeDeferred = unmountedPending
    view.rerender(<Harness enabled />)
    const unmountSignal = capturedSignal
    view.unmount()
    expect(unmountSignal?.aborted).toBe(true)

    await act(async () => {
      unmountedPending.resolve('too-late')
      await unmountedPending.promise
    })
  })

  it('aborts the first mount under StrictMode double-mount and resolves the second mount cleanly', async () => {
    const first = createDeferred<string>()
    const second = createDeferred<string>()
    const attempts = [first, second]
    const signals: AbortSignal[] = []
    const onSuccess = vi.fn()

    function Harness() {
      const resource = useAbortableResource(
        (signal) => {
          signals.push(signal)
          return attempts[signals.length - 1]!.promise
        },
        [],
        { initialData: 'pending', onSuccess },
      )
      return (
        <div>
          <span data-testid="data">{resource.data}</span>
          <span data-testid="loading">{String(resource.loading)}</span>
        </div>
      )
    }

    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    )

    expect(signals).toHaveLength(2)
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    await act(async () => {
      second.resolve('final')
      await second.promise
    })
    expect(screen.getByTestId('data').textContent).toBe('final')
    expect(screen.getByTestId('loading').textContent).toBe('false')
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledWith('final')

    await act(async () => {
      first.resolve('stale-first')
      await first.promise
    })
    expect(screen.getByTestId('data').textContent).toBe('final')
    expect(onSuccess).toHaveBeenCalledTimes(1)
  })
})
