import { expect, it, vi } from 'vitest'
import { queryPetBalance } from '../src/balance.ts'

const signal = () => new AbortController().signal
it('includes recharge and bonus wallets by currency without floating point loss', async () => {
  const result = await queryPetBalance('deepseek-account', async () => ({ status: 'ready',
    value: [{ currency: 'CNY', balance: '0.10' }, { currency: 'CNY', balance: '0.20' }],
    bonusWallets: [{ currency: 'CNY', balance: '0.005' }, { currency: 'USD', balance: '4.125' }],
  }), signal())
  expect(result).toEqual({ ok: true, provider: 'deepseek-account', wallets: [
    { currency: 'CNY', recharge: '0.30', bonus: '0.005', total: '0.305' },
    { currency: 'USD', recharge: '0.00', bonus: '4.125', total: '4.125' },
  ] })
})
it('does not query an unrelated Platform account for an API-key provider', async () => {
  const read = vi.fn()
  expect(await queryPetBalance('deepseek-official', read, signal())).toEqual({ ok: false,
    provider: 'deepseek-official', reason: 'credential-missing' })
  expect(read).not.toHaveBeenCalled()
})
it('distinguishes missing service, signed-out and failed queries', async () => {
  expect(await queryPetBalance('deepseek-account', undefined, signal())).toMatchObject({ reason: 'account-unavailable' })
  expect(await queryPetBalance('deepseek-account', async () => null, signal())).toMatchObject({ reason: 'not-signed-in' })
  expect(await queryPetBalance('deepseek-account', async () => ({ status: 'failed' }), signal())).toMatchObject({ reason: 'query-failed' })
})
it('supports bonus-only wallets and refuses absent or malformed amounts instead of inventing zero', async () => {
  expect(await queryPetBalance('deepseek-account', async () => ({ status: 'ready', value: [],
    bonusWallets: [{ currency: 'CNY', balance: '5' }] }), signal())).toMatchObject({ ok: true,
    wallets: [{ currency: 'CNY', recharge: '0.00', bonus: '5.00', total: '5.00' }] })
  for (const value of [[], [{ currency: 'CNY', balance: 'NaN' }], [{ currency: 'CNY', balance: '' }]]) {
    expect(await queryPetBalance('deepseek-account', async () => ({ status: 'ready', value, bonusWallets: [] }), signal()))
      .toMatchObject({ ok: false, reason: 'invalid-response' })
  }
})
it('keeps upstream failures out of the public result', async () => {
  const result = await queryPetBalance('deepseek-account', async () => { throw new Error('private upstream details') }, signal())
  expect(result).toEqual({ ok: false, provider: 'deepseek-account', reason: 'query-failed' })
})
it('rejects cancellation before and after the existing account service read', async () => {
  const controller = new AbortController(), read = vi.fn()
  controller.abort(new Error('cancelled'))
  await expect(queryPetBalance('deepseek-account', read, controller.signal)).rejects.toThrow('cancelled')
  expect(read).not.toHaveBeenCalled()
  const later = new AbortController()
  await expect(queryPetBalance('deepseek-account', async () => {
    later.abort(new Error('late-cancelled'))
    return { status: 'ready', value: [{ currency: 'CNY', balance: '5' }], bonusWallets: [] }
  }, later.signal)).rejects.toThrow('late-cancelled')
})
