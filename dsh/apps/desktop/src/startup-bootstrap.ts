/** Concurrent post-host-ready bootstrap checks and cold-start timing telemetry. */

/** Allowlisted desktop cold-start phase identifiers for diagnostic timing telemetry. */
export type StartupPhaseName = 'manifest' | 'host' | 'auth' | 'welcome' | 'analytics' | 'locale'

/** Canonical display order for formatted cold-start timing telemetry. */
const STARTUP_PHASE_ORDER: readonly StartupPhaseName[] = [
  'host',
  'auth',
  'welcome',
  'locale',
  'analytics',
  'manifest',
]

/** Deterministic, non-negative timing snapshot for one desktop cold start (in milliseconds). */
export interface StartupTimingReport {
  /** Total elapsed milliseconds since the startup timer started. */
  readonly totalMs: number
  /** Per-phase elapsed milliseconds keyed only by allowlisted phase identifiers. */
  readonly phases: Readonly<Partial<Record<StartupPhaseName, number>>>
}

/** Configuration options for {@link createStartupTimer}. */
export interface StartupTimerOptions {
  /** Monotonic clock returning milliseconds; defaults to `performance.now`. */
  readonly now?: () => number
}

/** Lightweight monotonic phase tracker for desktop cold-start diagnostics. */
export interface StartupTimer {
  /**
   * Measure one asynchronous startup phase and record its non-negative duration.
   * Records elapsed time even when `run` rejects so partial timings remain observable.
   * @param phase - Startup phase identifier from the fixed diagnostic allowlist.
   * @param run - Asynchronous phase work to measure.
   * @returns Resolution value of `run`.
   */
  measure<T>(phase: StartupPhaseName, run: () => Promise<T>): Promise<T>
  /**
   * Record a pre-measured duration (in milliseconds) for one startup phase.
   * Negative or non-finite values are clamped to `0`.
   * @param phase - Startup phase identifier from the fixed diagnostic allowlist.
   * @param durationMs - Elapsed duration in milliseconds.
   */
  record(phase: StartupPhaseName, durationMs: number): void
  /**
   * Capture a deterministic immutable timing snapshot in non-negative milliseconds.
   * @returns Current total and per-phase timing report.
   */
  snapshot(): StartupTimingReport
  /**
   * Format the current timing snapshot as one concise diagnostic line without secrets or PII.
   * @returns Formatted diagnostic timing summary.
   */
  format(): string
}

/** Input callbacks for post-host-ready concurrent desktop startup checks. */
export interface ConcurrentStartupChecksInput<TWelcome> {
  /** Exchange the Host launch URL for an authority-bound cookie header (fatal on failure). */
  readonly authenticate: (signal?: AbortSignal) => Promise<string>
  /** Authenticate and connect the native welcome RPC client (fatal on failure). */
  readonly connectWelcome: (signal?: AbortSignal) => Promise<TWelcome>
  /** Query native product analytics policy (isolated; falls back to `false` on failure). */
  readonly checkAnalyticsEnabled: (welcome: TWelcome, signal?: AbortSignal) => Promise<boolean>
  /**
   * Optional locale preference read started concurrently with `checkAnalyticsEnabled`
   * immediately after `connectWelcome` resolves.
   */
  readonly readLocalePreference?: (welcome: TWelcome, signal?: AbortSignal) => Promise<string | null>
  /**
   * Whether to await `readLocalePreference` before resolving `runConcurrentStartupChecks`
   * (default `true`). When `false`, returns the in-flight `localePreferencePromise` so callers
   * can transition backend readiness before awaiting locale I/O.
   */
  readonly awaitLocalePreference?: boolean
  /** Optional abort signal cancelling pending checks and suppressing follow-up probes. */
  readonly signal?: AbortSignal
  /** Optional startup timer updated with `auth`, `welcome`, `analytics`, and `locale` phases. */
  readonly timer?: StartupTimer
}

/** Outputs and timing snapshot from {@link runConcurrentStartupChecks}. */
export interface ConcurrentStartupChecksResult<TWelcome> {
  /** Authority-bound cookie header returned by `authenticate`. */
  readonly hostCookie: string
  /** Connected native welcome backend returned by `connectWelcome`. */
  readonly welcome: TWelcome
  /** Isolated product analytics policy (`false` when the probe fails). */
  readonly analyticsEnabled: boolean
  /**
   * Resolved locale preference when `readLocalePreference` was provided and awaited.
   * Omitted when `readLocalePreference` was omitted or deferred via `awaitLocalePreference: false`.
   */
  readonly localePreference?: string | null
  /**
   * In-flight locale preference promise when `readLocalePreference` was provided with
   * `awaitLocalePreference: false`.
   */
  readonly localePreferencePromise?: Promise<string | null>
  /** Deterministic timing snapshot captured when the awaited checks settled. */
  readonly timings: StartupTimingReport
}

type WelcomeChainOutcome<TWelcome> =
  | {
    readonly welcome: TWelcome
    readonly analyticsEnabled: boolean
    readonly hasLocale: false
  }
  | {
    readonly welcome: TWelcome
    readonly analyticsEnabled: boolean
    readonly hasLocale: true
    readonly localePreference: string | null
  }

function sanitizeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0
  return Math.round(durationMs)
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const message = typeof reason === 'string' && reason.length > 0
    ? reason
    : 'Desktop startup checks aborted'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/**
 * Format a {@link StartupTimingReport} into one concise diagnostic log line containing
 * only allowlisted phase identifiers and non-negative millisecond counts.
 * @param report - Cold-start timing snapshot to format.
 * @returns Single-line summary such as `desktop startup ready in 120ms (host=80ms, auth=12ms, welcome=20ms, locale=15ms)`.
 */
export function formatStartupTimingReport(report: StartupTimingReport): string {
  const totalMs = sanitizeDurationMs(report.totalMs)
  const parts: string[] = []
  for (const phase of STARTUP_PHASE_ORDER) {
    const duration = report.phases[phase]
    if (duration !== undefined) {
      parts.push(`${phase}=${sanitizeDurationMs(duration)}ms`)
    }
  }
  if (parts.length === 0) return `desktop startup ready in ${totalMs}ms`
  return `desktop startup ready in ${totalMs}ms (${parts.join(', ')})`
}

/**
 * Create a lightweight monotonic phase timer for desktop cold-start diagnostics.
 * @param options - Optional clock override for deterministic testing.
 * @returns Stateful startup timer exposing phase measurement, snapshotting, and formatting.
 */
export function createStartupTimer(options: StartupTimerOptions = {}): StartupTimer {
  const now = options.now ?? (() => performance.now())
  const startedAt = now()
  const recorded = new Map<StartupPhaseName, number>()

  const record = (phase: StartupPhaseName, durationMs: number): void => {
    recorded.set(phase, sanitizeDurationMs(durationMs))
  }

  const measure = async <T>(phase: StartupPhaseName, run: () => Promise<T>): Promise<T> => {
    const begin = now()
    try {
      return await run()
    } finally {
      record(phase, now() - begin)
    }
  }

  const snapshot = (): StartupTimingReport => {
    const phases: Partial<Record<StartupPhaseName, number>> = {}
    for (const phase of STARTUP_PHASE_ORDER) {
      const duration = recorded.get(phase)
      if (duration !== undefined) {
        phases[phase] = duration
      }
    }
    return {
      totalMs: sanitizeDurationMs(now() - startedAt),
      phases,
    }
  }

  const format = (): string => formatStartupTimingReport(snapshot())

  return { measure, record, snapshot, format }
}

/**
 * Execute independent post-host-ready desktop handshakes concurrently while preserving
 * exact dependency ordering, fatal error propagation, analytics failure isolation, and
 * abort cleanup semantics.
 *
 * Dependency graph:
 * - `authenticate` and `connectWelcome` are independent and run concurrently.
 * - `checkAnalyticsEnabled` and optional `readLocalePreference` depend only on `connectWelcome`,
 *   so both start concurrently as soon as `connectWelcome` settles without waiting for `authenticate`.
 * - `authenticate`, `connectWelcome`, and awaited `readLocalePreference` propagate failures;
 *   `checkAnalyticsEnabled` is isolated and falls back to `false`.
 * @param input - Startup handshake callbacks, optional abort signal, and optional timer.
 * @returns Settled handshake results, optional deferred locale promise, and timing snapshot.
 */
export async function runConcurrentStartupChecks<TWelcome>(
  input: ConcurrentStartupChecksInput<TWelcome>,
): Promise<ConcurrentStartupChecksResult<TWelcome>> {
  const timer = input.timer ?? createStartupTimer()
  const signal = input.signal
  if (signal?.aborted === true) {
    throw toAbortError(signal)
  }

  const awaitLocale = input.awaitLocalePreference !== false
  const state: {
    stopped: boolean
    settled: boolean
    deferredLocalePromise: Promise<string | null> | undefined
  } = {
    stopped: false,
    settled: false,
    deferredLocalePromise: undefined,
  }

  const authPromise = timer.measure('auth', () => input.authenticate(signal))
  void authPromise.catch(() => {
    state.stopped = true
  })

  const welcomeChain: Promise<WelcomeChainOutcome<TWelcome>> = timer
    .measure('welcome', () => input.connectWelcome(signal))
    .then(async (welcome): Promise<WelcomeChainOutcome<TWelcome>> => {
      if (state.stopped || signal?.aborted === true) {
        return { welcome, analyticsEnabled: false, hasLocale: false }
      }

      const analyticsPromise = timer.measure('analytics', async () => {
        try {
          return await input.checkAnalyticsEnabled(welcome, signal)
        } catch {
          return false
        }
      })

      let localePromise: Promise<string | null> | undefined
      if (input.readLocalePreference !== undefined) {
        const readLocale = input.readLocalePreference
        localePromise = timer.measure('locale', () => readLocale(welcome, signal))
        void localePromise.catch((error: unknown) => {
          if (state.stopped || signal?.aborted === true || isAbortError(error)) return
          console.warn(
            '[desktop/startup] locale preference probe rejected:',
            error instanceof Error ? error.name : typeof error,
          )
        })
      }

      if (localePromise !== undefined && awaitLocale) {
        const [analyticsEnabled, localePreference] = await Promise.all([analyticsPromise, localePromise])
        return { welcome, analyticsEnabled, hasLocale: true, localePreference }
      }

      if (localePromise !== undefined) {
        state.deferredLocalePromise = localePromise
      }
      const analyticsEnabled = await analyticsPromise
      return { welcome, analyticsEnabled, hasLocale: false }
    })
  void welcomeChain.catch(() => {
    state.stopped = true
  })

  const work = Promise.all([authPromise, welcomeChain])
  void work.catch((error: unknown) => {
    if (state.stopped || signal?.aborted === true || isAbortError(error)) return
    console.warn(
      '[desktop/startup] concurrent startup checks rejected:',
      error instanceof Error ? error.name : typeof error,
    )
  })

  let onAbort: (() => void) | undefined
  try {
    const [hostCookie, welcomeOutcome] = signal === undefined
      ? await work
      : await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            state.stopped = true
            reject(toAbortError(signal))
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    state.settled = true
    return {
      hostCookie,
      welcome: welcomeOutcome.welcome,
      analyticsEnabled: welcomeOutcome.analyticsEnabled,
      ...(welcomeOutcome.hasLocale ? { localePreference: welcomeOutcome.localePreference } : {}),
      ...(state.deferredLocalePromise !== undefined ? { localePreferencePromise: state.deferredLocalePromise } : {}),
      timings: timer.snapshot(),
    }
  } finally {
    if (!state.settled) state.stopped = true
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
