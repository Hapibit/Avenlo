/**
 * Pure unknown-to-record type narrowing guards shared by Desktop host modules.
 */

/** Narrow an unknown value to a non-null, non-array object record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
