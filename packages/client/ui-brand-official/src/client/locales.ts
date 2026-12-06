/** Locale-owned copy for the official Avenlo brand occupants. */

/** Simplified Chinese brand copy (key-set source of truth). */
export const zh = {
  'brand.name': 'Avenlo',
} as const

/** Stable keys shared by the official brand dictionaries. */
export type BrandKey = keyof typeof zh

/** English brand copy with the complete matching Chinese key set. */
export const en: Record<BrandKey, string> = {
  'brand.name': 'Avenlo',
}

/**
 * Resolve locale-owned brand copy without requiring an injected locale service.
 * @param key - Brand dictionary key.
 * @returns localized brand wordmark string.
 */
export function brandCopy(key: BrandKey): string {
  return en[key]
}
