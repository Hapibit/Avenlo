/**
 * Format a display-only currency amount; wallet strings never pass through floating point.
 * @param value Candidate value to validate, transform, or persist.
 * @returns The formatted amount for the displayed balance.
 */
export function formatMoney(value: string | number): string {
  if (typeof value === 'number' && !Number.isFinite(value)) return '金额异常'
  const raw = String(value)
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(raw)
  if (!match || raw.length > 120) return '金额异常'
  const negative = match[1] === '-'
  const whole = match[2]
  if (whole === undefined) return '金额异常'
  const fraction = match[3] ?? ''
  const exponent = Number(match[4] ?? 0)
  if (Math.abs(exponent) > 308) return '金额异常'
  const digits = whole + fraction
  const point = whole.length + exponent
  const integer = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/u, '')
  const decimals = point < 0 ? '0'.repeat(-point) + digits : digits.slice(point)
  const nonzero = /[1-9]/u.test(integer + decimals)
  const sign = negative && nonzero ? '-' : ''
  if (integer === '0' && !/[1-9]/u.test(decimals.slice(0, 2)) && nonzero) return negative ? '-0.01 至 0 之间' : '<0.01'
  let cents = BigInt(integer) * 100n + BigInt(decimals.padEnd(2, '0').slice(0, 2))
  if ((decimals[2] ?? '0') >= '5') cents += 1n
  return `${sign}${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`
}

type Wallet = { currency: string; total: string; recharge: string; bonus: string }

/**
 * Bound the notice without cutting a currency name or amount.
 * @param wallets Provider account balances to include in the display.
 * @returns The compact display of the available wallet balances.
 */
export function formatWallets(wallets: readonly Wallet[]): string {
  const prefix = '余额（约）：'
  const limit = 256
  const entries: string[] = []
  const suffix = (count: number) => count > 0 ? `等 ${count} 个币种未显示` : ''
  for (const [i, wallet] of wallets.entries()) {
    const total = formatMoney(wallet.total)
    const full = `${wallet.currency} ${total}（充值 ${formatMoney(wallet.recharge)}，赠金 ${formatMoney(wallet.bonus)}）`
    const compact = `${wallet.currency} ${total}（分项未显示）`
    const remaining = wallets.length - i - 1
    const fits = (candidate: string) => {
      const parts = [...entries, candidate, ...(remaining ? [suffix(remaining)] : [])]
      return (prefix + parts.join(' / ')).length <= limit
    }
    if (fits(full)) entries.push(full)
    else if (fits(compact)) entries.push(compact)
    else {
      entries.push(suffix(wallets.length - i))
      break
    }
  }
  return prefix + entries.join(' / ')
}
