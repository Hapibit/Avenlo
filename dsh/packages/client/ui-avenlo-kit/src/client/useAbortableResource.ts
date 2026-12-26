/** Reusable abort-aware async resource hook with monotonic stale-response protection. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DependencyList,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { normalizeUnknownError } from './dynamic-rpc.ts'

/** Configuration options for {@link useAbortableResource}. */
export interface UseAbortableResourceOptions<T> {
  /** Whether loading is permitted (default `true`). Flipping `false` aborts any in-flight request. */
  readonly enabled?: boolean | undefined
  /** Initial data value before the first successful load (and optional reset value). */
  readonly initialData?: T | undefined
  /** Automatically run the loader on mount and dependency changes (default `true`). Set `false` for manual `refresh()` flows. */
  readonly immediate?: boolean | undefined
  /** Reset `data` back to `initialData` (or `undefined`) and clear `error` when `enabled` becomes `false` (default `false`). */
  readonly resetOnDisable?: boolean | undefined
  /** Optional callback invoked after a non-stale load resolves. */
  readonly onSuccess?: ((data: T) => void) | undefined
  /** Optional callback invoked after a non-stale load rejects (never invoked for aborted loads). */
  readonly onError?: ((error: Error) => void) | undefined
}

/** Reactive state and controls returned by {@link useAbortableResource}. */
export interface AbortableResourceResult<T> {
  /** Latest non-stale data value. */
  readonly data: T
  /** Whether an active (non-stale) load is currently in flight. */
  readonly loading: boolean
  /** Normalized error from the latest failed non-stale load, or `null` when healthy. */
  readonly error: Error | null
  /** Abort any prior in-flight load and start a fresh load (no-op when `enabled` is `false`). */
  readonly refresh: () => void
  /** Cancel any in-flight load and clear `loading` without changing `data`. */
  readonly abort: () => void
  /** Direct state setter for optimistic updates or imperative overrides. */
  readonly setData: Dispatch<SetStateAction<T>>
  /** Clear the current error without triggering a reload. */
  readonly clearError: () => void
}

function depsEqual(prev: DependencyList, next: DependencyList): boolean {
  if (prev.length !== next.length) return false
  for (let index = 0; index < prev.length; index += 1) {
    if (!Object.is(prev[index], next[index])) return false
  }
  return true
}

/**
 * Manage an abortable async resource with automatic unmount/dependency cancellation and a monotonic generation guard.
 * @param loader - Async loader receiving a per-attempt `AbortSignal`.
 * @param deps - Dependency list triggering reloads while `enabled` and `immediate` are `true`.
 * @param options - Enablement, required `initialData`, immediate toggle, reset behavior, and lifecycle callbacks.
 * @returns Resource snapshot (`data`, `loading`, `error`) and imperative controls (`refresh`, `abort`, `setData`, `clearError`).
 */
export function useAbortableResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  options: UseAbortableResourceOptions<T> & { readonly initialData: T },
): AbortableResourceResult<T>
/**
 * Manage an abortable async resource with automatic unmount/dependency cancellation and a monotonic generation guard.
 * @param loader - Async loader receiving a per-attempt `AbortSignal`.
 * @param deps - Dependency list triggering reloads while `enabled` and `immediate` are `true` (default `[]`).
 * @param options - Optional enablement, initial data, immediate toggle, reset behavior, and lifecycle callbacks.
 * @returns Resource snapshot (`data`, `loading`, `error`) and imperative controls (`refresh`, `abort`, `setData`, `clearError`).
 */
export function useAbortableResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps?: DependencyList,
  options?: UseAbortableResourceOptions<T>,
): AbortableResourceResult<T | undefined>
export function useAbortableResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList = [],
  options: UseAbortableResourceOptions<T> = {},
): AbortableResourceResult<T> | AbortableResourceResult<T | undefined> {
  const {
    enabled = true,
    initialData,
    immediate = true,
    resetOnDisable = false,
    onSuccess,
    onError,
  } = options

  const [data, setData] = useState<T | undefined>(initialData)
  const [loading, setLoading] = useState<boolean>(enabled && immediate)
  const [error, setError] = useState<Error | null>(null)

  const mountedRef = useRef(true)
  const controllerRef = useRef<AbortController | null>(null)
  const generationRef = useRef(0)

  const loaderRef = useRef(loader)
  const enabledRef = useRef(enabled)
  const initialDataRef = useRef(initialData)
  const onSuccessRef = useRef(onSuccess)
  const onErrorRef = useRef(onError)
  const prevConfigRef = useRef<{ enabled: boolean; immediate: boolean; resetOnDisable: boolean } | undefined>(undefined)
  const prevDepsRef = useRef<DependencyList | undefined>(undefined)

  useEffect(() => {
    loaderRef.current = loader
    enabledRef.current = enabled
    initialDataRef.current = initialData
    onSuccessRef.current = onSuccess
    onErrorRef.current = onError
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      controllerRef.current?.abort()
      controllerRef.current = null
      prevConfigRef.current = undefined
      prevDepsRef.current = undefined
    }
  }, [])

  const abort = useCallback((): void => {
    generationRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    if (mountedRef.current) {
      setLoading(false)
    }
  }, [])

  const refresh = useCallback((): void => {
    if (!enabledRef.current) {
      abort()
      return
    }
    generationRef.current += 1
    const generation = generationRef.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    setError(null)

    const settleSuccess = (value: T): void => {
      if (!mountedRef.current || generation !== generationRef.current) return
      controllerRef.current = null
      setData(value)
      setLoading(false)
      onSuccessRef.current?.(value)
    }

    const settleFailure = (thrown: unknown): void => {
      if (!mountedRef.current || generation !== generationRef.current) return
      controllerRef.current = null
      const normalized = normalizeUnknownError(thrown, 'Request failed')
      setError(normalized)
      setLoading(false)
      onErrorRef.current?.(normalized)
    }

    try {
      void Promise.resolve(loaderRef.current(controller.signal)).then(settleSuccess, settleFailure)
    } catch (thrown: unknown) {
      settleFailure(thrown)
    }
  }, [abort])

  useEffect(() => {
    const prevConfig = prevConfigRef.current
    const prevDeps = prevDepsRef.current
    const configChanged = prevConfig === undefined
      || prevConfig.enabled !== enabled
      || prevConfig.immediate !== immediate
      || prevConfig.resetOnDisable !== resetOnDisable
    const depsChanged = prevDeps === undefined || !depsEqual(prevDeps, deps)
    prevConfigRef.current = { enabled, immediate, resetOnDisable }
    prevDepsRef.current = deps
    if (!configChanged && !depsChanged) return
    if (!enabled) {
      abort()
      if (resetOnDisable) {
        setData(initialDataRef.current)
        setError(null)
      }
      return
    }
    if (immediate) {
      refresh()
    } else if (prevDeps !== undefined && depsChanged) {
      abort()
    }
  })

  const clearError = useCallback((): void => {
    setError(null)
  }, [])

  return {
    data,
    loading,
    error,
    refresh,
    abort,
    setData,
    clearError,
  }
}
