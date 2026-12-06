/** Provider-aware display-safe balance projection; credentials stay within the Host. */
import { BALANCE_CREDENTIAL_REFS, InvalidBalanceResponse, readProviderBalance } from './balance-providers.ts'
/** Public outcome of a provider balance lookup. */
export type PetBalanceResult = {
  ok: true
  provider: string
  wallets: { currency: string; recharge: string; bonus: string; total: string }[]
} | {
  ok: true
  provider: string
  windows: {
    rolling?: { percent: number; capUsd?: number; resetsAt?: string }
    weekly?: { percent: number; capUsd?: number; resetsAt?: string }
    monthly: { percent: number; capUsd?: number; resetsAt?: string }
  }
  usage?: { totalTokens: number; inputTokens: number; outputTokens: number; requests: number; spentUsd: number }
} | {
  ok: false
  provider: string
  reason: 'unsupported' | 'credential-missing' | 'account-unavailable' | 'not-signed-in' | 'query-failed' | 'invalid-response'
}

type Decimal = { units: bigint; scale: number }
function decimal(value: unknown): Decimal {
  if (typeof value !== 'string' || value.length > 100 || !/^-?\d+(?:\.\d+)?$/u.test(value)) {
    throw new TypeError('invalid wallet amount')
  }
  const [whole = '', fraction = ''] = value.split('.')
  return { units: BigInt(whole + fraction), scale: fraction.length }
}
function add(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale)
  return { units: left.units * 10n ** BigInt(scale - left.scale) + right.units * 10n ** BigInt(scale - right.scale), scale }
}
function amount(value: Decimal): string {
  const scale = Math.max(2, value.scale)
  const units = value.units * 10n ** BigInt(scale - value.scale)
  const absolute = (units < 0n ? -units : units).toString().padStart(scale + 1, '0')
  return `${units < 0n ? '-' : ''}${absolute.slice(0, -scale)}.${absolute.slice(-scale)}`
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('invalid balance response')
  return value as Record<string, unknown>
}
function aggregate(value: unknown, wallets: Map<string, { recharge: Decimal; bonus: Decimal }>, kind: 'recharge' | 'bonus'): void {
  if (!Array.isArray(value) || value.length > 64) throw new TypeError('invalid balance wallets')
  const rows: unknown[] = value
  for (const row of rows) {
    const wallet = object(row)
    if (wallet.currency !== 'CNY' && wallet.currency !== 'USD') throw new TypeError('unsupported wallet currency')
    const current = wallets.get(wallet.currency) ?? { recharge: { units: 0n, scale: 2 }, bonus: { units: 0n, scale: 2 } }
    current[kind] = add(current[kind], decimal(wallet.balance))
    wallets.set(wallet.currency, current)
  }
}

/**
 * Query the selected provider through existing Host capabilities and fixed provider endpoints.
 * @param provider Captured current model provider ID.
 * @param resolveAccount Existing Host account service's display-safe getBalance callback, without credentials.
 * @param signal Request/plugin lifetime; late results after cancellation are rejected.
 * @param options Optional Host credential resolver and injectable transport for the three API-key providers.
 * @returns Provider-labelled recharge plus bonus balances, or an explicit unavailable reason; never an invented zero.
 */
export async function queryPetBalance(
  provider: string, resolveAccount: (() => Promise<unknown>) | undefined, signal: AbortSignal,
  options?: { resolveKey?(ref: string): Promise<string | undefined>; fetch?: typeof fetch },
): Promise<PetBalanceResult> {
  signal.throwIfAborted()
  if (provider !== 'deepseek-account') {
    if (!Object.hasOwn(BALANCE_CREDENTIAL_REFS, provider)) return { ok: false, provider, reason: 'unsupported' }
    if (options?.resolveKey === undefined) return { ok: false, provider, reason: 'credential-missing' }
    try {
      const ref = BALANCE_CREDENTIAL_REFS[provider]
      if (ref === undefined) return { ok: false, provider, reason: 'unsupported' }
      const key = await options.resolveKey(ref)
      signal.throwIfAborted()
      if (key === undefined || key.trim().length === 0) return { ok: false, provider, reason: 'credential-missing' }
      return await readProviderBalance(provider, key, signal, options.fetch ?? globalThis.fetch)
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, provider, reason: error instanceof InvalidBalanceResponse ? 'invalid-response' : 'query-failed' }
    }
  }
  if (resolveAccount === undefined) return { ok: false, provider, reason: 'account-unavailable' }
  let snapshot: unknown
  try { snapshot = await resolveAccount() }
  catch { signal.throwIfAborted(); return { ok: false, provider, reason: 'query-failed' } }
  signal.throwIfAborted()
  if (snapshot === null || snapshot === undefined) return { ok: false, provider, reason: 'not-signed-in' }
  try {
    const source = object(snapshot)
    if (source.status === 'failed') return { ok: false, provider, reason: 'query-failed' }
    if (source.status !== 'ready') throw new TypeError('invalid balance status')
    const wallets = new Map<string, { recharge: Decimal; bonus: Decimal }>()
    aggregate(source.value, wallets, 'recharge')
    aggregate(source.bonusWallets, wallets, 'bonus')
    if (wallets.size === 0) throw new TypeError('no wallet data')
    return { ok: true, provider, wallets: [...wallets].map(([currency, value]) => ({
      currency, recharge: amount(value.recharge), bonus: amount(value.bonus), total: amount(add(value.recharge, value.bonus)),
    })) }
  } catch { return { ok: false, provider, reason: 'invalid-response' } }
}
