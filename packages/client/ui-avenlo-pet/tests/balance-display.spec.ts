import { assert, it } from 'vitest'
import { formatMoney } from '../src/client/balance-display.ts'

it('formats decimal amounts without floating point loss', () => {
  assert.equal(formatMoney('9.63885658000000000'), '9.64')
  assert.equal(formatMoney('999999999999999999.995'), '1000000000000000000.00')
  assert.equal(formatMoney('-0.00001'), '-0.01 至 0 之间')
  assert.equal(formatMoney('-0.009'), '-0.01 至 0 之间')
  assert.equal(formatMoney('0.004'), '<0.01')
  assert.equal(formatMoney('0.00001'), '<0.01')
  assert.equal(formatMoney('-1.995'), '-2.00')
  assert.equal(formatMoney('0.000'), '0.00')
  assert.equal(formatMoney('invalid'), '金额异常')
  assert.equal(formatMoney(9.63885658), '9.64')
  assert.equal(formatMoney(Number.NaN), '金额异常')
})

it('keeps complete wallet entries within the notice budget', async () => {
  const { formatWallets } = await import('../src/client/balance-display.ts')
  const wallet = (currency: string, total = '0.008') => ({ currency, total, recharge: '0.004', bonus: '0.004' })
  assert.equal(formatWallets([wallet('CNY')]), '余额（约）：CNY <0.01（充值 <0.01，赠金 <0.01）')
  const many = formatWallets(Array.from({ length: 64 }, (_, i) => wallet(`CUR${i}`)))
  assert.ok(many.length <= 256)
  assert.match(many, /等 \d+ 个币种未显示$/u)
  assert.ok(!many.includes('CUR64'))
  const huge = formatWallets([wallet('CNY', '9'.repeat(100))])
  assert.ok(huge.length <= 256)
  assert.ok(huge.includes('9'.repeat(100)))
  const compact = formatWallets([{ currency: 'C'.repeat(50), total: '1', recharge: '9'.repeat(100), bonus: '9'.repeat(100) }])
  assert.equal(compact, '余额（约）：' + 'C'.repeat(50) + ' 1.00（分项未显示）')
  const shown = (many.match(/CUR\d+/gu) ?? []).length
  assert.ok(many.endsWith(`等 ${64 - shown} 个币种未显示`))
  const oversized = formatWallets([wallet('X'.repeat(250), '9'.repeat(100))])
  assert.ok(oversized.length <= 256)
  assert.match(oversized, /1 个币种未显示/u)
  for (let count = 1; count <= 20; count++) {
    const text = formatWallets(Array.from({ length: count }, (_, i) => wallet(`C${i}`)))
    assert.ok(text.length <= 256)
    assert.ok(!text.endsWith(' / '))
  }
})
