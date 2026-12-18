/**
 * Default worker budget shared by repository gates, builds, linters, and Vitest configurations.
 *
 * In CI (`CI=true` or `CI=1`) the general worker budget is the CPU count Node reports for the runner.
 * Elsewhere it is capped at {@link LOCAL_PARALLELISM_CAP}, or {@link LOCAL_TEST_PARALLELISM_CAP} for Vitest forks,
 * because `os.availableParallelism()` reports host CPUs rather than a container's CPU quota and local runs
 * share the workstation. Vitest-specific overrides (`DSH_VITEST_MAX_WORKERS`, `DSH_LOCAL_TEST_PARALLELISM`) apply
 * only through {@link vitestParallelism}, leaving builds, linters, and generic gate schedulers unaffected.
 */

import { availableParallelism } from 'node:os'

/** Largest default worker count outside CI. */
export const LOCAL_PARALLELISM_CAP = 12

/** Largest default Vitest fork count on Windows (`win32`) unless explicitly overridden. */
export const LOCAL_WINDOWS_TEST_PARALLELISM_CAP = 12

/** Largest default Vitest fork count outside CI on POSIX hosts (`linux`, `darwin`). */
export const LOCAL_POSIX_TEST_PARALLELISM_CAP = 48

/**
 * Determine whether the provided environment represents a CI runner (`CI=true` or `CI=1`).
 * @param env - Environment dictionary to inspect (defaults to `process.env`).
 * @returns `true` when `CI` is `'true'` or `'1'` (trimmed, case-insensitive).
 */
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CI?.trim().toLowerCase()
  return raw === 'true' || raw === '1'
}

/**
 * Resolve the default local Vitest fork cap for a host platform.
 * Windows process-fork spawn overhead causes severe CPU contention above 12 forks.
 * @param platform - Node OS platform identifier (defaults to `process.platform`).
 * @returns Platform-appropriate local Vitest fork cap (`12` on `win32`, `48` elsewhere).
 */
export function localTestParallelismCap(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? LOCAL_WINDOWS_TEST_PARALLELISM_CAP : LOCAL_POSIX_TEST_PARALLELISM_CAP
}

/** Largest default Vitest fork count outside CI for the current host platform, for unit and coverage runs. */
export const LOCAL_TEST_PARALLELISM_CAP: number = localTestParallelismCap()

function normalizePositiveCount(value: number): number {
  if (!Number.isFinite(value)) return 1
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : 1
}

function effectiveLocalCap(cap: number, platform: NodeJS.Platform): number {
  const safeCap = normalizePositiveCount(cap)
  return platform === 'win32' ? Math.min(safeCap, LOCAL_WINDOWS_TEST_PARALLELISM_CAP) : safeCap
}

function parsePositiveIntOverride(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * Resolve the general default worker budget for builds, linters, and gate schedulers.
 * Vitest-specific overrides (`DSH_VITEST_MAX_WORKERS` / `DSH_LOCAL_TEST_PARALLELISM`) are intentionally ignored here.
 * @param env - Environment whose `CI` (`true` or `1`) selects CI vs local budgeting.
 * @param available - CPU count Node reports for this process (values `<= 0` clamp to `1`).
 * @param cap - Local cap (defaults to {@link LOCAL_PARALLELISM_CAP}).
 * @param platform - Node OS platform identifier (defaults to `process.platform`).
 * @returns `Math.max(1, available)` in CI, otherwise capped at `cap` (and at `12` on `win32`).
 */
export function defaultParallelism(
  env: NodeJS.ProcessEnv = process.env,
  available: number = availableParallelism(),
  cap: number = LOCAL_PARALLELISM_CAP,
  platform: NodeJS.Platform = process.platform,
): number {
  const safeAvailable = normalizePositiveCount(available)
  if (isCiEnvironment(env)) return safeAvailable
  return Math.min(safeAvailable, effectiveLocalCap(cap, platform))
}

/**
 * Resolve the Vitest worker/fork budget, honoring Vitest-specific env overrides in both local and CI runs.
 * Overrides are bounded to `[1, Math.max(1, available)]`; Windows keeps the fork safety cap in CI unless overridden.
 * @param env - Environment carrying `CI` and optional `DSH_VITEST_MAX_WORKERS` / `DSH_LOCAL_TEST_PARALLELISM`.
 * @param available - CPU count Node reports for this process (values `<= 0` clamp to `1`).
 * @param cap - Optional custom cap (defaults to {@link localTestParallelismCap} for `platform`).
 * @param platform - Node OS platform identifier (defaults to `process.platform`).
 * @returns Bounded Vitest worker count in `[1, Math.max(1, available)]`.
 */
export function vitestParallelism(
  env: NodeJS.ProcessEnv = process.env,
  available: number = availableParallelism(),
  cap?: number,
  platform: NodeJS.Platform = process.platform,
): number {
  const safeAvailable = normalizePositiveCount(available)
  const explicitOverride = parsePositiveIntOverride(env.DSH_VITEST_MAX_WORKERS)
    ?? parsePositiveIntOverride(env.DSH_LOCAL_TEST_PARALLELISM)
  if (explicitOverride !== undefined) return Math.min(safeAvailable, explicitOverride)
  const resolvedCap = effectiveLocalCap(cap ?? localTestParallelismCap(platform), platform)
  if (isCiEnvironment(env)) {
    return platform === 'win32' ? Math.min(safeAvailable, resolvedCap) : safeAvailable
  }
  return Math.min(safeAvailable, resolvedCap)
}

/**
 * Format the resolved general worker budget and its source for gate/build startup logs.
 * @param env - Environment whose `CI` value selects the budget.
 * @param available - CPU count Node reports for this process.
 * @param cap - Local cap (defaults to {@link LOCAL_PARALLELISM_CAP}).
 * @param platform - Node OS platform identifier (defaults to `process.platform`).
 * @returns Human-readable budget string reflecting resolved workers, available CPUs, `cap`, `platform`, and source.
 */
export function describeDefaultParallelism(
  env: NodeJS.ProcessEnv = process.env,
  available: number = availableParallelism(),
  cap: number = LOCAL_PARALLELISM_CAP,
  platform: NodeJS.Platform = process.platform,
): string {
  const safeAvailable = normalizePositiveCount(available)
  const effectiveCap = effectiveLocalCap(cap, platform)
  const workers = defaultParallelism(env, safeAvailable, cap, platform)
  if (isCiEnvironment(env)) {
    return `${String(workers)} CI worker(s) of ${String(safeAvailable)} CPU(s) (${platform})`
  }
  const source = workers < safeAvailable
    ? `local cap ${String(effectiveCap)}, ${platform}`
    : `local CPUs, cap ${String(effectiveCap)}, ${platform}`
  return `${String(workers)} local default worker(s) of ${String(safeAvailable)} CPU(s) (${source})`
}
