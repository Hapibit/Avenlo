/** Session-storage draft persistence and pure persona comparison helpers for companion editors. */
import type { CompanionStyle, GrowthId, UserAddressEntry } from '@deepseek-ai/dsh-avenlo-companion/types'
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { isCompanionStyle } from './companion-card.ts'
import type {
  CompanionEditDrafts,
  CompanionIdentityDraft,
  CompanionPersonaBase,
  CompanionStyleDraft,
} from './types.ts'

/**
 * Resolve playfulness (0..100), falling back from legacy sass (0|1|2 -> 15|50|85).
 * @param style - Style record or legacy partial style.
 * @returns Playfulness integer in 0..100.
 */
export function normalizePlayfulness(style: Pick<CompanionStyle, 'sass'> & { playfulness?: number }): number {
  return typeof style.playfulness === 'number' && Number.isInteger(style.playfulness)
    ? style.playfulness
    : style.sass === 0 ? 15 : style.sass === 2 ? 85 : 50
}

/**
 * Resolve proactivity (0..100), defaulting to 50 independently of playfulness.
 * @param style - Style record or legacy partial style.
 * @returns Proactivity integer in 0..100.
 */
export function normalizeProactivity(style: { proactivity?: number }): number {
  return typeof style.proactivity === 'number' && Number.isInteger(style.proactivity) ? style.proactivity : 50
}

/** Copy the committed base so drafts never retain a Host object reference. */
export function personaBaseOf(persona: CompanionPersonaBase): CompanionPersonaBase {
  return structuredClone({ name: persona.name, description: persona.description, style: persona.style })
}

/** Whether the identity card's own committed fields still match the current base. */
export function samePersonaIdentity(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return left.name === right.name && left.description === right.description
}

/** Normalize user-address entries by trimming names and omitting default scene markers. */
export function normalizeAddressList(entries: readonly UserAddressEntry[] | undefined): readonly UserAddressEntry[] {
  if (entries === undefined || entries.length === 0) return []
  return entries
    .map(entry => ({
      name: entry.name.trim(),
      ...(entry.scene === undefined || entry.scene === 'default' ? {} : { scene: entry.scene }),
    }))
    .filter(entry => entry.name.length > 0)
}

/** Whether two user-address entry lists normalize to identical entries. */
export function sameUserAddresses(left: readonly UserAddressEntry[] | undefined, right: readonly UserAddressEntry[] | undefined): boolean {
  const a = normalizeAddressList(left)
  const b = normalizeAddressList(right)
  return a.length === b.length && a.every((entry, idx) => {
    const other = b[idx]
    return other !== undefined && entry.name === other.name && entry.scene === other.scene
  })
}

/** Deep value comparison for the expression card; the Host always returns every style field. */
export function sameCompanionStyle(left: CompanionStyle, right: CompanionStyle): boolean {
  return left.length === right.length
    && left.sass === right.sass
    && normalizePlayfulness(left) === normalizePlayfulness(right)
    && normalizeProactivity(left) === normalizeProactivity(right)
    && left.cute === right.cute && left.action === right.action
    && left.swearLevel === right.swearLevel && left.filler === right.filler
    && left.selfMock === right.selfMock && left.custom === right.custom
    && left.swearWords.length === right.swearWords.length && left.swearWords.every((word, index) => word === right.swearWords[index])
    && sameUserAddresses(left.userAddresses, right.userAddresses)
}

/** Whether the expression card's own committed fields still match the current base. */
export function samePersonaStyle(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return sameCompanionStyle(left.style, right.style)
}

/** Whether both cards still rest on the same committed base. */
export function samePersonaBase(left: CompanionPersonaBase, right: CompanionPersonaBase): boolean {
  return samePersonaIdentity(left, right) && samePersonaStyle(left, right)
}

const COMPANION_DRAFT_STORAGE_KEY = 'avenlo.companion.persona-drafts.v1'

/** Browser-session cache for per-card persona drafts; each expected base is that card's CAS revision. */
export interface StoredCompanionDrafts {
  version: 1
  identity: CompanionIdentityDraft | null
  style: CompanionStyleDraft | null
  trait: string
  traitEdit: CompanionEditDrafts['traitEdit']
}

function isPersonaBase(value: unknown): value is CompanionPersonaBase {
  return isPlainRecord(value) && typeof value.name === 'string' && typeof value.description === 'string' && isCompanionStyle(value.style)
}

function storedIdentity(value: unknown): CompanionIdentityDraft | null {
  if (!isPlainRecord(value) || !isPersonaBase(value.expected) || !isPlainRecord(value.value)) return null
  const draft = value.value
  if (typeof draft.name !== 'string' || typeof draft.description !== 'string') return null
  return { expected: value.expected, value: { name: draft.name, description: draft.description } }
}

function storedStyle(value: unknown): CompanionStyleDraft | null {
  if (!isPlainRecord(value) || !isPersonaBase(value.expected) || !isCompanionStyle(value.value) || typeof value.words !== 'string') return null
  return { expected: value.expected, value: value.value, words: value.words }
}

function storedTraitEdit(value: unknown): CompanionEditDrafts['traitEdit'] | undefined {
  if (value === null) return null
  if (!isPlainRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string') return undefined
  return { id: value.id as GrowthId, text: value.text }
}

function storedDrafts(value: unknown): StoredCompanionDrafts | null {
  if (!isPlainRecord(value) || value.version !== 1) return null
  const identity = value.identity === null ? null : storedIdentity(value.identity)
  const style = value.style === null ? null : storedStyle(value.style)
  const traitEdit = storedTraitEdit(value.traitEdit)
  if ((value.identity !== null && identity === null) || (value.style !== null && style === null)
    || typeof value.trait !== 'string' || traitEdit === undefined) return null
  return { version: 1, identity, style, trait: value.trait, traitEdit }
}

/** Read previously persisted companion persona editor drafts from sessionStorage if valid. */
export function readCompanionDrafts(): StoredCompanionDrafts | null {
  try {
    const raw = window.sessionStorage.getItem(COMPANION_DRAFT_STORAGE_KEY)
    return raw === null ? null : storedDrafts(JSON.parse(raw))
  } catch {
    // The session cache is optional; malformed or blocked storage falls back to committed values.
    return null
  }
}

/** Persist active companion persona editor drafts into sessionStorage, removing when clean. */
export function writeCompanionDrafts(drafts: CompanionEditDrafts): void {
  try {
    if (drafts.identity === null && drafts.style === null && drafts.trait === '' && drafts.traitEdit === null) {
      window.sessionStorage.removeItem(COMPANION_DRAFT_STORAGE_KEY)
      return
    }
    const stored: StoredCompanionDrafts = { version: 1, ...drafts }
    window.sessionStorage.setItem(COMPANION_DRAFT_STORAGE_KEY, JSON.stringify(stored))
  } catch (error) {
    // A blocked store only loses the optional session mirror; the in-memory draft remains.
    console.debug('[avenlo-memory] sessionStorage draft write skipped:', error)
  }
}

/** Reconcile persisted companion editor drafts against the latest committed Host baseline. */
export function restoreCompanionDrafts(stored: StoredCompanionDrafts, committed: CompanionPersonaBase): CompanionEditDrafts {
  return {
    identity: stored.identity !== null && samePersonaIdentity(stored.identity.expected, committed)
      ? { expected: committed, value: stored.identity.value } : null,
    style: stored.style !== null && samePersonaStyle(stored.style.expected, committed)
      ? { expected: committed, value: stored.style.value, words: stored.style.words } : null,
    trait: stored.trait,
    traitEdit: stored.traitEdit,
  }
}
