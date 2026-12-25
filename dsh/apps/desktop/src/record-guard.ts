/**
 * Pure unknown-to-record type narrowing guards shared by Desktop host modules.
 */

/** Narrow an unknown value to a non-null, non-array object record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return `value` narrowed to a record when it is a non-null, non-array object, else `undefined`. */
export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined
}
