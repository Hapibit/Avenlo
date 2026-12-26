/** Selectively adapted from the pinned dsh-pet MIT balance providers; credentials remain Host-only. */
import type { PetBalanceResult } from './balance.ts'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { hasAsciiControl, isRecord, pickDefined } from './shared.ts'

/** Credential references used by the provider balance query. */
export const BALANCE_CREDENTIAL_REFS: Readonly<Record<string, string>> = Object.freeze({
  'deepseek-official': 'DEEPSEEK_API_KEY', 'opencode-go': 'OPENCODE_GO_API_KEY', commandcode: 'COMMANDCODE_API_KEY',
})
/** Identifies a provider reply that does not match the balance contract. */
export class InvalidBalanceResponse extends Error {}
/** Provider replies are small JSON documents; bound parsing before constructing a Remote response. */
const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_WALLETS = 64
function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new InvalidBalanceResponse('invalid response')
  return value
}
function number(value: unknown): number {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '') throw new InvalidBalanceResponse('invalid number')
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidBalanceResponse('invalid number')
  return parsed
}
function money(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100 || !/^-?\d+(?:\.\d+)?$/u.test(value)) {
    throw new InvalidBalanceResponse('invalid amount')
  }
  return value
}
function string(value: unknown, maxBytes = 128): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > maxBytes || hasAsciiControl(value)) {
    throw new InvalidBalanceResponse('invalid string')
  }
  return value
}
async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  const size = Number(response.headers.get('content-length'))
  if (Number.isFinite(size) && size > MAX_RESPONSE_BYTES) {
    try {
      await response.body?.cancel()
    } catch (error: unknown) {
      if (!(error instanceof TypeError)) reportPetUnexpectedFallback('balance-body-cancel', error)
    }
    throw new InvalidBalanceResponse('balance response too large')
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new InvalidBalanceResponse('missing balance response')
  const abort = () => {
    void reader.cancel().catch((error: unknown) => {
      console.warn('pet: balance response cancellation failed', error instanceof Error ? error.name : typeof error)
    })
  }
  signal.addEventListener('abort', abort, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true }), parts: string[] = []
  let bytes = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        try {
          await reader.cancel()
        } catch (error: unknown) {
          if (!(error instanceof TypeError)) reportPetUnexpectedFallback('balance-reader-cancel', error)
        }
        throw new InvalidBalanceResponse('balance response too large')
      }
      parts.push(decoder.decode(chunk.value, { stream: true }))
    }
    parts.push(decoder.decode())
    const parsed: unknown = JSON.parse(parts.join(''))
    return parsed
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof InvalidBalanceResponse) throw error
    throw new InvalidBalanceResponse('invalid balance JSON')
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock() }
}
async function pause(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const finish = () => { signal.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, 800)
    const abort = () => {
      clearTimeout(timer); signal.removeEventListener('abort', abort)
      reject(signal.reason instanceof Error ? signal.reason : new Error('balance request cancelled'))
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
async function read(url: string, key: string, signal: AbortSignal, http: typeof fetch): Promise<unknown> {
  let response: Response | undefined
  let requestSignal = signal
  for (let attempt = 0; attempt < 4; attempt++) {
    signal.throwIfAborted()
    try {
      requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      response = await http(url, { method: 'GET', redirect: 'error',
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'avenlo-pet-balance' },
        signal: requestSignal,
      })
      break
    } catch {
      signal.throwIfAborted()
      if (attempt === 3) throw new Error('balance transport failed')
      await pause(signal)
    }
  }
  signal.throwIfAborted()
  if (response === undefined || !response.ok) throw new Error('balance request failed')
  let body: unknown
  try { body = await json(response, requestSignal) }
  catch { signal.throwIfAborted(); requestSignal.throwIfAborted(); throw new InvalidBalanceResponse('invalid JSON') }
  signal.throwIfAborted()
  return body
}
type Window = { percent: number; capUsd?: number; resetsAt?: string }
function window(value: unknown): Window {
  const row = object(value), used = number(row.used), cap = number(row.cap)
  if (cap <= 0) throw new InvalidBalanceResponse('invalid cap')
  let resetsAt: string | undefined
  if (typeof row.resetAt === 'string' && row.resetAt.length > 0) resetsAt = string(row.resetAt)
  else if (typeof row.resetAt === 'number' && row.resetAt > 0) {
    const time = new Date(row.resetAt < 1_000_000_000_000 ? row.resetAt * 1000 : row.resetAt)
    if (Number.isFinite(time.getTime())) resetsAt = time.toISOString()
  }
  return { percent: used / cap * 100, capUsd: cap, ...pickDefined({ resetsAt }) }
}
/**
 * Read one allowlisted provider with its already-resolved credential.
 * @param provider Fixed provider route. @param key Host-only credential. @param signal Caller cancellation.
 * @param http Fetch transport, injectable for local tests. @returns Provider-specific money or usage windows.
 * @param key Key selecting the value from the owning registry.
 * @param signal Cancellation signal for the owning request or subscription.
 * @returns The available provider balance or its structured failure reason.
 */
export async function readProviderBalance(
  provider: string, key: string, signal: AbortSignal, http: typeof fetch,
): Promise<PetBalanceResult> {
  if (provider === 'deepseek-official') {
    const infos = object(await read('https://api.deepseek.com/user/balance', key, signal, http)).balance_infos
    if (!Array.isArray(infos) || infos.length === 0 || infos.length > MAX_WALLETS) {
      throw new InvalidBalanceResponse('invalid balance_infos')
    }
    const rows: unknown[] = infos
    return { ok: true, provider, wallets: rows.map((value) => {
      const row = object(value)
      return { currency: string(row.currency, 16), total: money(row.total_balance),
        recharge: money(row.topped_up_balance), bonus: money(row.granted_balance) }
    }) }
  }
  if (provider === 'opencode-go') {
    const usage = object(object(await read('https://opencode.ai/zen/go/v1/usage', key, signal, http)).usage)
    const parse = (value: unknown): Window => {
      const row = object(value)
      return { percent: number(row.percent), resetsAt: string(row.resetsAt) }
    }
    return { ok: true, provider, windows: { rolling: parse(usage.rolling), weekly: parse(usage.weekly), monthly: parse(usage.monthly) } }
  }
  if (provider !== 'commandcode') throw new InvalidBalanceResponse('unsupported provider')
  const base = 'https://api.commandcode.ai/alpha/'
  const who = object(await read(`${base}whoami?limits=1`, key, signal, http))
  const org = who.org === undefined || who.org === null ? undefined : object(who.org)
  const orgId = typeof org?.id === 'string' && org.id.length > 0 ? string(org.id, 512) : undefined
  const query = orgId === undefined ? '' : `?orgId=${encodeURIComponent(orgId)}`
  const root = object(await read(`${base}billing/credits${query}`, key, signal, http)), credits = object(root.credits)
  let subscription: unknown
  try { subscription = await read(`${base}billing/subscriptions${query}`, key, signal, http) }
  catch { signal.throwIfAborted(); subscription = undefined }
  const summary = object(await read(`${base}usage/summary${query}`, key, signal, http))
  const fields = [credits.monthlyCredits, credits.purchasedCredits, credits.freeCredits]
  if (fields.every(value => value === undefined || value === null)) throw new InvalidBalanceResponse('missing credits')
  const remaining = fields.reduce<number>((sum, value) => sum + (value === undefined || value === null ? 0 : number(value)), 0)
  const spent = number(summary.totalCost), pool = spent + remaining
  if (!Number.isFinite(pool)) throw new InvalidBalanceResponse('invalid credit pool')
  const monthly: Window = { percent: pool > 0 ? spent / pool * 100 : 0, ...pickDefined({ capUsd: pool > 0 ? pool : undefined }) }
  if (subscription !== undefined) {
    try {
      const data = object(subscription).data
      if (data !== undefined && data !== null) {
        const periodEnd = object(data).currentPeriodEnd
        if (typeof periodEnd === 'string' && periodEnd.length > 0) monthly.resetsAt = string(periodEnd)
      }
    } catch (error: unknown) {
      if (!(error instanceof InvalidBalanceResponse)) reportPetUnexpectedFallback('balance-subscription', error)
    }
  }
  const windows: { rolling?: Window; weekly?: Window; monthly: Window } = { monthly }
  const rawLimits = root.windowLimits ?? credits.windowLimits
  if (rawLimits !== undefined) {
    try {
      const limits = object(rawLimits)
      if (limits.limited === true) {
        for (const [srcKey, dstKey, cue] of [
          ['fiveHour', 'rolling', 'balance-rolling-window'],
          ['weekly', 'weekly', 'balance-weekly-window'],
        ] as const) {
          try {
            if (limits[srcKey] !== undefined) windows[dstKey] = window(limits[srcKey])
          } catch (error: unknown) {
            if (!(error instanceof InvalidBalanceResponse)) reportPetUnexpectedFallback(cue, error)
          }
        }
      }
    } catch (error: unknown) {
      if (!(error instanceof InvalidBalanceResponse)) reportPetUnexpectedFallback('balance-limits', error)
    }
  }
  const usageFields = [summary.totalTokens, summary.totalTokensIn, summary.totalTokensOut, summary.totalCount, summary.totalCost]
  let usage: { totalTokens: number; inputTokens: number; outputTokens: number; requests: number; spentUsd: number } | undefined
  try {
    if (usageFields.every(value => value !== undefined && value !== null && value !== '')) {
      usage = { totalTokens: number(summary.totalTokens), inputTokens: number(summary.totalTokensIn),
        outputTokens: number(summary.totalTokensOut), requests: number(summary.totalCount), spentUsd: spent }
    }
  } catch { usage = undefined }
  return { ok: true, provider, windows, ...pickDefined({ usage }) }
}
