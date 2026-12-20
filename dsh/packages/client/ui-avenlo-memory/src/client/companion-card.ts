/**
 * Pure portable schema, serialization, strict boundary validation, and Windows-safe naming
 * for shareable Avenlo companion persona cards.
 *
 * Only shareable identity (`name`, `description`) and `CompanionStyle` are ever serialized;
 * private memories, mood history, vitals, diaries, growth traits, and session IDs are excluded.
 */
import type { CompanionStyle, PersonaRecord, UserAddressEntry, UserAddressScene } from '@deepseek-ai/dsh-avenlo-companion/types'

/** Current version tag for portable companion persona cards. */
export const COMPANION_CARD_SCHEMA_VERSION = 1 as const

/** Canonical discriminator for Avenlo companion persona card JSON files. */
export const COMPANION_CARD_KIND = 'avenlo-companion-card' as const

/** Hard UTF-8 byte ceiling (64 KB) enforced before JSON parsing. */
export const COMPANION_CARD_MAX_BYTES = 64 * 1024

/** Maximum length for companion persona `name`, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_NAME_LENGTH = 128

/** Maximum length for companion persona `description`, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_DESCRIPTION_LENGTH = 2048

/** Maximum length for `style.custom`, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_CUSTOM_STYLE_LENGTH = 1200

/** Maximum count of `style.swearWords` entries, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_SWEAR_WORDS = 12

/** Maximum length of one `style.swearWords` entry, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_SWEAR_WORD_LENGTH = 64

/** Portable companion persona card filename extension. */
export const COMPANION_CARD_FILE_EXTENSION = '.avenlo-companion.json'

/** Maximum count of `style.userAddresses` entries, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_USER_ADDRESSES = 8

/** Maximum UTF-8 byte length of one `style.userAddresses` name, matching Host persistence invariants. */
export const COMPANION_CARD_MAX_USER_ADDRESS_BYTES = 32

/** Ordered user address scene options, matching Host persistence invariants. */
export const USER_ADDRESS_SCENES: readonly UserAddressScene[] = ['default', 'casual', 'focus', 'late_night', 'hype']

/** Allowed companion expression length modes, matching Host schema invariants. */
export const COMPANION_STYLE_LENGTHS: readonly CompanionStyle['length'][] = ['short', 'normal', 'long']

/** Allowed companion swear policy levels, matching Host schema invariants. */
export const COMPANION_STYLE_SWEAR_LEVELS: readonly CompanionStyle['swearLevel'][] = ['off', 'light', 'mid', 'custom']

const VALID_STYLE_LENGTHS = new Set<string>(COMPANION_STYLE_LENGTHS)
const VALID_SWEAR_LEVELS = new Set<string>(COMPANION_STYLE_SWEAR_LEVELS)
const VALID_USER_ADDRESS_SCENES = new Set<string>(USER_ADDRESS_SCENES)
const WINDOWS_RESERVED_BASENAMES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu
const MAX_FILENAME_STEM_CHARS = 64
const MAX_EXPORTED_AT_LENGTH = 64
const DEFAULT_FILENAME_STEM = 'companion'
const UTF8_ENCODER = new TextEncoder()

/** Shareable identity fields carried by a version 1 companion persona card. */
export interface CompanionPersonaCardIdentity {
  readonly name: string
  readonly description: string
}

/** Versioned portable companion persona card containing strictly shareable identity and style. */
export interface CompanionPersonaCardV1 {
  readonly schemaVersion: 1
  readonly kind: 'avenlo-companion-card'
  readonly exportedAt: string
  readonly identity: CompanionPersonaCardIdentity
  readonly style: CompanionStyle
}

/** Optional deterministic timestamp override for card serialization. */
export interface CompanionPersonaCardSerializeOptions {
  readonly exportedAt?: string | Date | undefined
}

/** Explicit domain error codes returned when validating an untrusted persona card payload. */
export type CompanionPersonaCardParseErrorReason =
  | 'too-large'
  | 'invalid-json'
  | 'invalid-kind'
  | 'unsupported-version'
  | 'invalid-identity'
  | 'invalid-style'

/** Discriminated parse result for untrusted companion persona card JSON text. */
export type CompanionPersonaCardParseResult =
  | { readonly ok: true; readonly card: CompanionPersonaCardV1 }
  | { readonly ok: false; readonly reason: CompanionPersonaCardParseErrorReason }

/**
 * Check whether an unknown value is a non-null plain object record (excluding arrays).
 * @param value - Unknown value to inspect.
 * @returns `true` when `value` is a non-array object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Check whether an unknown value is a supported {@link CompanionStyle} length mode.
 * @param value - Unknown length field value.
 * @returns `true` when `value` belongs to {@link COMPANION_STYLE_LENGTHS}.
 */
export function isCompanionStyleLength(value: unknown): value is CompanionStyle['length'] {
  return typeof value === 'string' && VALID_STYLE_LENGTHS.has(value)
}

/**
 * Check whether an unknown value is a supported {@link CompanionStyle} swear level.
 * @param value - Unknown swear level field value.
 * @returns `true` when `value` belongs to {@link COMPANION_STYLE_SWEAR_LEVELS}.
 */
export function isCompanionSwearLevel(value: unknown): value is CompanionStyle['swearLevel'] {
  return typeof value === 'string' && VALID_SWEAR_LEVELS.has(value)
}

/**
 * Check whether an unknown value is a supported {@link UserAddressScene}.
 * @param value - Unknown scene tag value.
 * @returns `true` when `value` belongs to {@link USER_ADDRESS_SCENES}.
 */
export function isUserAddressScene(value: unknown): value is UserAddressScene {
  return typeof value === 'string' && VALID_USER_ADDRESS_SCENES.has(value)
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * Derive legacy-compatible sass band (`0 | 1 | 2`) from 0..100 playfulness.
 * @param playfulness - Playfulness integer in 0..100.
 * @returns Legacy sass band 0, 1, or 2.
 */
export function sassFromPlayfulness(playfulness: number): 0 | 1 | 2 {
  return playfulness < 33 ? 0 : playfulness < 67 ? 1 : 2
}

/**
 * Validate the structural shape of a cached or draft {@link CompanionStyle} payload.
 * Allows omitted `playfulness` / `proactivity` fields for compatibility with legacy session drafts.
 * @param value - Unknown value parsed from session storage or draft state.
 * @returns `true` when `value` satisfies the structural `CompanionStyle` contract.
 */
export function isCompanionStyle(value: unknown): value is CompanionStyle {
  if (!isPlainRecord(value)) return false
  const words = value.swearWords
  const addresses = value.userAddresses
  const validAddresses = addresses === undefined || (
    Array.isArray(addresses) && addresses.every((entry: unknown) =>
      isPlainRecord(entry)
      && typeof entry.name === 'string'
      && (entry.scene === undefined || isUserAddressScene(entry.scene)))
  )
  return isCompanionStyleLength(value.length)
    && typeof value.sass === 'number' && typeof value.cute === 'number' && typeof value.action === 'number'
    && (value.playfulness === undefined || typeof value.playfulness === 'number')
    && (value.proactivity === undefined || typeof value.proactivity === 'number')
    && isCompanionSwearLevel(value.swearLevel)
    && Array.isArray(words) && words.every((word: unknown) => typeof word === 'string')
    && validAddresses
    && typeof value.filler === 'boolean' && typeof value.selfMock === 'boolean' && typeof value.custom === 'string'
}

function playfulnessFromLegacySass(sass: number): number {
  const band = clampInteger(sass, 0, 2)
  return band === 0 ? 15 : band === 2 ? 85 : 50
}

function resolveExportedAt(input: string | Date | undefined): string {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? new Date().toISOString() : input.toISOString()
  }
  if (typeof input === 'string' && input.trim() !== '' && !Number.isNaN(Date.parse(input))) {
    return input.trim()
  }
  return new Date().toISOString()
}

function normalizeStyleForExport(style: CompanionStyle): CompanionStyle {
  const playfulness = typeof style.playfulness === 'number' && Number.isFinite(style.playfulness)
    ? clampInteger(style.playfulness, 0, 100)
    : typeof style.sass === 'number' && Number.isFinite(style.sass)
      ? playfulnessFromLegacySass(style.sass)
      : 50
  const proactivity = typeof style.proactivity === 'number' && Number.isFinite(style.proactivity)
    ? clampInteger(style.proactivity, 0, 100)
    : 50
  const cute = typeof style.cute === 'number' && Number.isFinite(style.cute) ? clampInteger(style.cute, 0, 2) : 0
  const action = typeof style.action === 'number' && Number.isFinite(style.action) ? clampInteger(style.action, 0, 2) : 0
  const length: CompanionStyle['length'] = isCompanionStyleLength(style.length) ? style.length : 'normal'
  const swearLevel: CompanionStyle['swearLevel'] = isCompanionSwearLevel(style.swearLevel) ? style.swearLevel : 'off'
  const swearWords = Array.isArray(style.swearWords)
    ? style.swearWords
      .filter((word): word is string => typeof word === 'string')
      .map(word => word.trim())
      .filter(word => word.length > 0 && word.length <= COMPANION_CARD_MAX_SWEAR_WORD_LENGTH)
      .slice(0, COMPANION_CARD_MAX_SWEAR_WORDS)
    : []

  const userAddresses = normalizeUserAddressesForExport(style.userAddresses)

  return {
    length,
    sass: sassFromPlayfulness(playfulness),
    playfulness,
    proactivity,
    cute,
    action,
    swearLevel,
    swearWords,
    filler: style.filler,
    selfMock: style.selfMock,
    custom: typeof style.custom === 'string' ? style.custom : '',
    ...(userAddresses === undefined ? {} : { userAddresses }),
  }
}

function normalizeUserAddressesForExport(entries: readonly UserAddressEntry[] | undefined): UserAddressEntry[] | undefined {
  if (entries === undefined || entries.length === 0) return undefined
  const seen = new Set<string>()
  const out: UserAddressEntry[] = []
  for (const item of entries) {
    if (out.length >= COMPANION_CARD_MAX_USER_ADDRESSES) break
    const name = stripControlChars(item.name).replace(/\s+/gu, ' ').trim()
    if (name.length === 0 || utf8ByteLength(name) > COMPANION_CARD_MAX_USER_ADDRESS_BYTES) continue
    const key = name.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const scene = item.scene !== undefined && item.scene !== 'default' && isUserAddressScene(item.scene)
      ? item.scene
      : undefined
    out.push(scene === undefined ? { name } : { name, scene })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Measure the UTF-8 byte length of a string using the shared encoder.
 * @param value - Text string to measure.
 * @returns Exact UTF-8 encoded byte length.
 */
export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength
}

function containsNul(value: string): boolean {
  return value.includes('\u0000')
}

function stripControlChars(value: string): string {
  let result = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    result += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  return result
}

/**
 * Serialize only shareable companion identity and expression style to pretty UTF-8 JSON.
 * Any extra fields on caller objects (memories, mood, vitals, diary, growth, session IDs)
 * are explicitly omitted so private state can never leak into exported cards.
 * @param identity - Shareable companion name and base description.
 * @param style - Companion expression style settings.
 * @param options - Optional deterministic timestamp settings.
 * @returns Pretty-formatted UTF-8 JSON string representing {@link CompanionPersonaCardV1}.
 */
export function serializeCompanionPersonaCard(
  identity: Pick<PersonaRecord, 'name' | 'description'>,
  style: CompanionStyle,
  options?: CompanionPersonaCardSerializeOptions,
): string {
  const card: CompanionPersonaCardV1 = {
    schemaVersion: COMPANION_CARD_SCHEMA_VERSION,
    kind: COMPANION_CARD_KIND,
    exportedAt: resolveExportedAt(options?.exportedAt),
    identity: {
      name: identity.name.trim(),
      description: identity.description,
    },
    style: normalizeStyleForExport(style),
  }
  return `${JSON.stringify(card, null, 2)}\n`
}

/**
 * Strictly validate and normalize an untrusted companion persona card JSON string.
 * Enforces the 64 KB UTF-8 size cap, schema discriminator/version, bounded identity strings,
 * and clamped/validated expression style fields while discarding unknown properties.
 * @param rawText - Untrusted UTF-8 JSON content loaded from disk or clipboard.
 * @returns Discriminated union yielding either a sanitized {@link CompanionPersonaCardV1} or an explicit error code.
 */
export function parseCompanionPersonaCard(rawText: string): CompanionPersonaCardParseResult {
  if (typeof rawText !== 'string') {
    return { ok: false, reason: 'invalid-json' }
  }
  if (utf8ByteLength(rawText) > COMPANION_CARD_MAX_BYTES) {
    return { ok: false, reason: 'too-large' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, reason: 'invalid-json' }
  }

  if (parsed.kind !== COMPANION_CARD_KIND) {
    return { ok: false, reason: 'invalid-kind' }
  }

  if (parsed.schemaVersion !== COMPANION_CARD_SCHEMA_VERSION) {
    return { ok: false, reason: 'unsupported-version' }
  }

  let exportedAt: string
  if (parsed.exportedAt === undefined) {
    exportedAt = new Date().toISOString()
  } else if (
    typeof parsed.exportedAt === 'string'
    && parsed.exportedAt.length <= MAX_EXPORTED_AT_LENGTH
    && !containsNul(parsed.exportedAt)
    && !Number.isNaN(Date.parse(parsed.exportedAt))
  ) {
    exportedAt = parsed.exportedAt.trim()
  } else {
    return { ok: false, reason: 'invalid-json' }
  }

  if (!isPlainRecord(parsed.identity)) {
    return { ok: false, reason: 'invalid-identity' }
  }
  const rawName = parsed.identity.name
  const rawDescription = parsed.identity.description
  if (typeof rawName !== 'string' || typeof rawDescription !== 'string') {
    return { ok: false, reason: 'invalid-identity' }
  }
  if (containsNul(rawName) || containsNul(rawDescription)) {
    return { ok: false, reason: 'invalid-identity' }
  }
  const trimmedName = rawName.trim()
  if (
    trimmedName.length === 0
    || trimmedName.length > COMPANION_CARD_MAX_NAME_LENGTH
    || rawDescription.length > COMPANION_CARD_MAX_DESCRIPTION_LENGTH
  ) {
    return { ok: false, reason: 'invalid-identity' }
  }

  if (!isPlainRecord(parsed.style)) {
    return { ok: false, reason: 'invalid-style' }
  }
  const rawStyle = parsed.style

  const length = rawStyle.length
  if (!isCompanionStyleLength(length)) {
    return { ok: false, reason: 'invalid-style' }
  }

  const swearLevel = rawStyle.swearLevel
  if (!isCompanionSwearLevel(swearLevel)) {
    return { ok: false, reason: 'invalid-style' }
  }

  if (typeof rawStyle.filler !== 'boolean' || typeof rawStyle.selfMock !== 'boolean') {
    return { ok: false, reason: 'invalid-style' }
  }

  if (
    typeof rawStyle.custom !== 'string'
    || containsNul(rawStyle.custom)
    || rawStyle.custom.length > COMPANION_CARD_MAX_CUSTOM_STYLE_LENGTH
  ) {
    return { ok: false, reason: 'invalid-style' }
  }

  if (!Array.isArray(rawStyle.swearWords)) {
    return { ok: false, reason: 'invalid-style' }
  }
  const validatedWords: string[] = []
  for (const item of rawStyle.swearWords) {
    if (typeof item !== 'string' || containsNul(item)) {
      return { ok: false, reason: 'invalid-style' }
    }
    const word = item.trim()
    if (word.length === 0) continue
    if (word.length > COMPANION_CARD_MAX_SWEAR_WORD_LENGTH) {
      return { ok: false, reason: 'invalid-style' }
    }
    validatedWords.push(word)
  }
  if (validatedWords.length > COMPANION_CARD_MAX_SWEAR_WORDS) {
    return { ok: false, reason: 'invalid-style' }
  }

  let validatedAddresses: UserAddressEntry[] | undefined
  if (rawStyle.userAddresses !== undefined) {
    if (!Array.isArray(rawStyle.userAddresses) || rawStyle.userAddresses.length > COMPANION_CARD_MAX_USER_ADDRESSES) {
      return { ok: false, reason: 'invalid-style' }
    }
    const seenAddresses = new Set<string>()
    const parsedAddresses: UserAddressEntry[] = []
    for (const item of rawStyle.userAddresses) {
      if (!isPlainRecord(item) || typeof item.name !== 'string' || containsNul(item.name)) {
        return { ok: false, reason: 'invalid-style' }
      }
      const name = stripControlChars(item.name).replace(/\s+/gu, ' ').trim()
      if (name.length === 0 || utf8ByteLength(name) > COMPANION_CARD_MAX_USER_ADDRESS_BYTES) {
        return { ok: false, reason: 'invalid-style' }
      }
      if (item.scene !== undefined && !isUserAddressScene(item.scene)) {
        return { ok: false, reason: 'invalid-style' }
      }
      const dedupKey = name.toLocaleLowerCase()
      if (seenAddresses.has(dedupKey)) continue
      seenAddresses.add(dedupKey)
      const scene = item.scene !== undefined && item.scene !== 'default' ? item.scene : undefined
      parsedAddresses.push(scene === undefined ? { name } : { name, scene })
    }
    if (parsedAddresses.length > 0) validatedAddresses = parsedAddresses
  }

  const rawPlayfulness = rawStyle.playfulness
  const rawSass = rawStyle.sass
  if (rawPlayfulness !== undefined && (typeof rawPlayfulness !== 'number' || !Number.isFinite(rawPlayfulness))) {
    return { ok: false, reason: 'invalid-style' }
  }
  if (rawSass !== undefined && (typeof rawSass !== 'number' || !Number.isFinite(rawSass))) {
    return { ok: false, reason: 'invalid-style' }
  }
  if (rawPlayfulness === undefined && rawSass === undefined) {
    return { ok: false, reason: 'invalid-style' }
  }

  let playfulness: number
  if (rawPlayfulness !== undefined) {
    playfulness = clampInteger(rawPlayfulness, 0, 100)
  } else if (rawSass !== undefined) {
    playfulness = playfulnessFromLegacySass(rawSass)
  } else {
    return { ok: false, reason: 'invalid-style' }
  }
  const sass = sassFromPlayfulness(playfulness)

  const rawProactivity = rawStyle.proactivity
  const rawCute = rawStyle.cute
  const rawAction = rawStyle.action
  if (
    typeof rawProactivity !== 'number' || !Number.isFinite(rawProactivity)
    || typeof rawCute !== 'number' || !Number.isFinite(rawCute)
    || typeof rawAction !== 'number' || !Number.isFinite(rawAction)
  ) {
    return { ok: false, reason: 'invalid-style' }
  }

  const card: CompanionPersonaCardV1 = {
    schemaVersion: COMPANION_CARD_SCHEMA_VERSION,
    kind: COMPANION_CARD_KIND,
    exportedAt,
    identity: {
      name: trimmedName,
      description: rawDescription,
    },
    style: {
      length,
      sass,
      playfulness,
      proactivity: clampInteger(rawProactivity, 0, 100),
      cute: clampInteger(rawCute, 0, 2),
      action: clampInteger(rawAction, 0, 2),
      swearLevel,
      swearWords: validatedWords,
      filler: rawStyle.filler,
      selfMock: rawStyle.selfMock,
      custom: rawStyle.custom,
      ...(validatedAddresses === undefined ? {} : { userAddresses: validatedAddresses }),
    },
  }

  return { ok: true, card }
}

/**
 * Build a Windows-safe `.avenlo-companion.json` filename from a companion display name.
 * Strips path separators, Windows forbidden characters, control codes, trailing dots/spaces,
 * and avoids Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`..`LPT9`).
 * @param name - Companion display name.
 * @returns Sanitized filename ending with `.avenlo-companion.json`.
 */
export function buildCompanionCardFilename(name: string): string {
  const cleaned = stripControlChars(name)
    .replace(/[<>:"/\\|?*]+/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[.\-_ ]+|[.\-_ ]+$/gu, '')

  const truncated = Array.from(cleaned)
    .slice(0, MAX_FILENAME_STEM_CHARS)
    .join('')
    .replace(/[.\-_ ]+$/gu, '')

  let stem = truncated.length > 0 ? truncated : DEFAULT_FILENAME_STEM
  if (WINDOWS_RESERVED_BASENAMES.test(stem)) {
    stem = `${DEFAULT_FILENAME_STEM}-${stem}`
  }
  return `${stem}${COMPANION_CARD_FILE_EXTENSION}`
}
