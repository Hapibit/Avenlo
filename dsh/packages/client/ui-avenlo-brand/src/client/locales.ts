/**
 * `avenlo.brand` namespace dictionaries for the Avenlo hero headline.
 *
 * `zh` is the key-set source of truth; `en` matches every key identically.
 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'hero.headline': '一起想，一起做',
} satisfies Record<string, string>

/** The `avenlo.brand` namespace key union. */
export type BrandKey = keyof typeof zh

/** English dictionary, checked complete against the `zh` key set. */
export const en = {
  'hero.headline': 'Think together, build together',
} satisfies Record<BrandKey, string>
