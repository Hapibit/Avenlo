import { expect, it, vi } from 'vitest'
import { createProviderBalanceRegistry } from '../src/balance-providers.ts'
import { queryPetBalance } from '../src/balance.ts'

const signal = () => new AbortController().signal
function transport(bodies: unknown[]) {
  return vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(bodies.shift()), {
    status: 200, headers: { 'content-type': 'application/json' },
  }))
}
it('uses only the configured DeepSeek API credential and preserves each returned wallet', async () => {
  const http = transport([{ balance_infos: [{ currency: 'CNY', total_balance: '3.123', granted_balance: '1.12',
      topped_up_balance: '2.003' }] }]), key = vi.fn(async () => 'synthetic-key')
  expect(await queryPetBalance('deepseek-official', undefined, signal(), { resolveKey: key, fetch: http }))
    .toMatchObject({ ok: true, wallets: [{ currency: 'CNY', total: '3.123', bonus: '1.12', recharge: '2.003' }] })
  expect(key).toHaveBeenCalledExactlyOnceWith('DEEPSEEK_API_KEY')
  const [input, init] = http.mock.lastCall ?? []
  expect(input).toBe('https://api.deepseek.com/user/balance')
  expect(init?.redirect).toBe('error')
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-key')
})
it('reports configured OpenCode Go windows rather than querying the Platform account', async () => {
  const http = transport([{ usage: { rolling: { percent: 10, resetsAt: 'rolling-reset' },
    weekly: { percent: 20, resetsAt: 'weekly-reset' }, monthly: { percent: 30, resetsAt: 'monthly-reset' } } }])
  const account = vi.fn()
  expect(await queryPetBalance('opencode-go', account, signal(), { resolveKey: async () => 'synthetic', fetch: http }))
    .toMatchObject({ ok: true, windows: { rolling: { percent: 10, resetsAt: 'rolling-reset' },
      weekly: { percent: 20 }, monthly: { percent: 30 } } })
  expect(account).not.toHaveBeenCalled()
})
it('queries CommandCode in order with the encoded organization identity and optional subscription', async () => {
  const http = transport([{ org: { id: 'a/b?x' } }, { credits: { monthlyCredits: 8, purchasedCredits: 0, freeCredits: 0 },
    windowLimits: { limited: true, fiveHour: { used: 1, cap: 10 }, weekly: { used: 2, cap: 20 } } },
  { data: { currentPeriodEnd: 'month-reset' } }, { totalCost: 2 }])
  expect(await queryPetBalance('commandcode', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http }))
    .toMatchObject({ ok: true, windows: { rolling: { percent: 10, capUsd: 10 },
      weekly: { percent: 10, capUsd: 20 }, monthly: { percent: 20, capUsd: 10, resetsAt: 'month-reset' } } })
  expect(http.mock.calls.map(([url]) => typeof url === 'string' ? url : url instanceof URL ? url.href : url.url)).toEqual([
    'https://api.commandcode.ai/alpha/whoami?limits=1',
    'https://api.commandcode.ai/alpha/billing/credits?orgId=a%2Fb%3Fx',
    'https://api.commandcode.ai/alpha/billing/subscriptions?orgId=a%2Fb%3Fx',
    'https://api.commandcode.ai/alpha/usage/summary?orgId=a%2Fb%3Fx',
  ])
})
it('never performs HTTP with missing credentials or an unsupported provider', async () => {
  const http = transport([]), key = vi.fn(async () => undefined)
  expect(await queryPetBalance('deepseek-official', undefined, signal(), { resolveKey: key, fetch: http }))
    .toMatchObject({ ok: false, reason: 'credential-missing' })
  expect(await queryPetBalance('openai', undefined, signal(), { resolveKey: key, fetch: http }))
    .toMatchObject({ ok: false, reason: 'unsupported' })
  expect(key).toHaveBeenCalledTimes(1)
  expect(http).not.toHaveBeenCalled()
})
it('does not retry authorization failures and sanitizes error details', async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValue(new Response('private error synthetic-key', { status: 401 }))
  const result = await queryPetBalance('deepseek-official', undefined, signal(), { resolveKey: async () => 'synthetic-key', fetch: http })
  expect(result).toMatchObject({ ok: false, reason: 'query-failed' })
  expect(http).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(result)).not.toContain('synthetic-key')
})
it('rejects malformed provider balances and respects request cancellation', async () => {
  const control = new AbortController(), http = vi.fn<typeof fetch>().mockImplementation(async () => {
    control.abort(new Error('cancelled-query'))
    return new Response('{}')
  })
  await expect(queryPetBalance('deepseek-official', undefined, control.signal, {
    resolveKey: async () => 'synthetic', fetch: http,
  })).rejects.toThrow('cancelled-query')
  expect(await queryPetBalance('opencode-go', undefined, signal(), {
    resolveKey: async () => 'synthetic', fetch: transport([{ usage: {} }]),
  })).toMatchObject({ ok: false, reason: 'invalid-response' })
})
it('uses the default CommandCode organization and preserves a complete period usage summary', async () => {
  const http = transport([{}, { credits: { monthlyCredits: 8 } }, {},
    { totalCost: 2, totalTokens: 100, totalTokensIn: 60, totalTokensOut: 40, totalCount: 3 }])
  expect(await queryPetBalance('commandcode', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http }))
    .toMatchObject({ ok: true, windows: { monthly: { percent: 20 } },
      usage: { totalTokens: 100, inputTokens: 60, outputTokens: 40, requests: 3, spentUsd: 2 } })
  expect(http.mock.calls.map(([url]) => typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).slice(1)).toEqual([
    'https://api.commandcode.ai/alpha/billing/credits',
    'https://api.commandcode.ai/alpha/billing/subscriptions',
    'https://api.commandcode.ai/alpha/usage/summary',
  ])
})
it('does not invent a partial CommandCode period summary', async () => {
  const http = transport([{ org: { id: 'one' } }, { credits: { monthlyCredits: 8 } }, {}, { totalCost: 2, totalTokens: 100 }])
  const result = await queryPetBalance('commandcode', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http })
  expect(result).toMatchObject({ ok: true })
  expect(result).not.toHaveProperty('usage')
})
it('omits malformed optional CommandCode subscription and individual windows without losing monthly usage', async () => {
  const http = transport([{ org: { id: 'one' } }, { credits: { monthlyCredits: 8 },
    windowLimits: { limited: true, fiveHour: { used: 1 }, weekly: { used: 2, cap: 20 } } },
  { data: 'unsupported-optional-shape' }, { totalCost: 2 }])
  const result = await queryPetBalance('commandcode', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http })
  expect(result).toMatchObject({ ok: true, windows: { monthly: { percent: 20 }, weekly: { percent: 10 } } })
  expect(result).not.toHaveProperty('windows.rolling')
  expect(result).not.toHaveProperty('windows.monthly.resetsAt')
})
it('retries transient transport failure with a timeout signal and stops backoff on cancellation', async () => {
  vi.useFakeTimers()
  try {
    const http = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('synthetic transport'))
      .mockResolvedValue(new Response(JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: '1',
        granted_balance: '0', topped_up_balance: '1' }] })))
    const pending = queryPetBalance('deepseek-official', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http })
    await vi.advanceTimersByTimeAsync(800)
    expect(await pending).toMatchObject({ ok: true })
    expect(http).toHaveBeenCalledTimes(2)
    expect(http.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
    const control = new AbortController(), blocked = vi.fn<typeof fetch>().mockRejectedValue(new Error('synthetic transport'))
    const cancelled = queryPetBalance('deepseek-official', undefined, control.signal, {
      resolveKey: async () => 'synthetic', fetch: blocked,
    })
    const check = expect(cancelled).rejects.toThrow('stop-backoff')
    await vi.advanceTimersByTimeAsync(0)
    control.abort(new Error('stop-backoff'))
    await check
    await vi.advanceTimersByTimeAsync(1000)
    expect(blocked).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
it('cancels an oversized response stream before consuming the rest and never exposes its body', async () => {
  let cancelled = false, pulls = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; controller.enqueue(new TextEncoder().encode('sensitive-upstream'.repeat(4096))) },
    cancel() { cancelled = true },
  })
  const http = vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
  const result = await queryPetBalance('deepseek-official', undefined, signal(), { resolveKey: async () => 'synthetic', fetch: http })
  expect(result).toMatchObject({ ok: false, reason: 'invalid-response' })
  expect(cancelled).toBe(true)
  expect(pulls).toBeLessThan(10)
  expect(JSON.stringify(result)).not.toContain('sensitive-upstream')
})
it('rejects excessive wallet counts and oversized display strings', async () => {
  const wallet = { currency: 'USD', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }
  for (const body of [
    { balance_infos: Array.from({ length: 1000 }, () => wallet) },
    { balance_infos: [{ ...wallet, currency: 'X'.repeat(1000) }] },
  ]) {
    expect(await queryPetBalance('deepseek-official', undefined, signal(), {
      resolveKey: async () => 'synthetic', fetch: transport([body]),
    })).toMatchObject({ ok: false, reason: 'invalid-response' })
  }
  const usage = { percent: 2, resetsAt: 'x'.repeat(1000) }
  expect(await queryPetBalance('opencode-go', undefined, signal(), {
    resolveKey: async () => 'synthetic', fetch: transport([{ usage: { rolling: usage, weekly: usage, monthly: usage } }]),
  })).toMatchObject({ ok: false, reason: 'invalid-response' })
})

it('dispatches custom registered balance adapters symmetrically without vendor special cases', async () => {
  const registry = createProviderBalanceRegistry()
  registry.register({
    id: 'acme-cloud',
    kind: 'api-key',
    credentialRef: 'ACME_API_KEY',
    async query(context) {
      const key = await context.resolveKey?.('ACME_API_KEY')
      if (!key) return { ok: false, provider: context.provider, reason: 'credential-missing' }
      return { ok: true, provider: context.provider, wallets: [{ currency: 'USD', recharge: '10.00', bonus: '2.00', total: '12.00' }] }
    },
  })
  expect(registry.credentialRefs()).toMatchObject({ 'acme-cloud': 'ACME_API_KEY' })
  expect(await queryPetBalance('acme-cloud', undefined, signal(), {
    registry, resolveKey: async ref => ref === 'ACME_API_KEY' ? 'acme-key' : undefined,
  })).toEqual({
    ok: true,
    provider: 'acme-cloud',
    wallets: [{ currency: 'USD', recharge: '10.00', bonus: '2.00', total: '12.00' }],
  })
})
