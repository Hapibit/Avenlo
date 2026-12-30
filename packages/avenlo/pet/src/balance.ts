/** Provider-agnostic balance query dispatcher backed by the balance adapter registry. */
import {
  DEFAULT_BALANCE_REGISTRY,
  InvalidBalanceResponse,
  type ProviderBalanceRegistry,
} from './balance-providers.ts'
import type { PetBalanceResult } from './types.ts'
export type { PetBalanceResult } from './types.ts'

/**
 * Query the selected provider through its registered balance adapter without vendor special-casing.
 * @param provider - Captured current model provider ID.
 * @param resolveAccount - Optional Host account service callback for account-backed adapters.
 * @param signal - Request/plugin lifetime; late results after cancellation are rejected.
 * @param options - Optional Host credential resolver, fetch transport, and custom adapter registry.
 * @returns Provider-labelled balance result or an explicit unavailable reason; never an invented zero.
 */
export async function queryPetBalance(
  provider: string,
  resolveAccount: (() => Promise<unknown>) | undefined,
  signal: AbortSignal,
  options?: {
    resolveKey?(ref: string): Promise<string | undefined>
    fetch?: typeof fetch
    registry?: ProviderBalanceRegistry
  },
): Promise<PetBalanceResult> {
  signal.throwIfAborted()
  const registry = options?.registry ?? DEFAULT_BALANCE_REGISTRY
  const adapter = registry.get(provider)
  if (adapter === undefined) return { ok: false, provider, reason: 'unsupported' }
  try {
    return await adapter.query({
      provider,
      signal,
      ...(resolveAccount === undefined ? {} : { resolveAccount }),
      ...(options?.resolveKey === undefined ? {} : { resolveKey: ref => options.resolveKey?.(ref) ?? Promise.resolve(undefined) }),
      fetch: options?.fetch ?? globalThis.fetch,
    })
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, provider, reason: error instanceof InvalidBalanceResponse ? 'invalid-response' : 'query-failed' }
  }
}
