import type { SubagentProvider } from './types.ts'

// Host code only: an identity and its exact preparation function, not a name.
// Like other in-process plugin capabilities this is not a sandbox against a
// malicious Host plugin with access to the module.
const safeProviders = new WeakMap<SubagentProvider, object>()

/**
 * Mark a reviewed in-process provider as safe for read-only planning delegation before registration.
 * @param provider - In-process continuable provider whose `prepareContinuable` hook is pinned.
 * @returns The same `provider` reference after recording its verified hook.
 * @internal
 */
export function markReadOnlyPlanningProvider<T extends SubagentProvider>(provider: T): T {
  const prepare: unknown = Reflect.get(provider, 'prepareContinuable')
  if (typeof prepare !== 'function' || provider.start !== undefined) {
    throw new Error('planning provider must use managed in-process creation')
  }
  safeProviders.set(provider, prepare)
  return provider
}

/**
 * Check whether both the registered provider and its original `prepareContinuable` hook are planning-safe.
 * @param provider - Registered subagent provider to verify.
 * @returns `true` when `provider` was marked read-only for planning and retains its original hook.
 * @internal
 */
export function isReadOnlyPlanningProvider(provider: SubagentProvider): boolean {
  const prepare: unknown = Reflect.get(provider, 'prepareContinuable')
  return provider.start === undefined && typeof prepare === 'function' && safeProviders.get(provider) === prepare
}
