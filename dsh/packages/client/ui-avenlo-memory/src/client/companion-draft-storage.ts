/** Session-storage draft persistence helpers for companion identity and style editors. */
import type { GrowthId } from '@deepseek-ai/dsh-avenlo-companion/types'
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { isCompanionStyle } from './companion-card.ts'
import { samePersonaIdentity, samePersonaStyle } from './CompanionSettings.tsx'
import type {
  CompanionEditDrafts,
  CompanionIdentityDraft,
  CompanionPersonaBase,
  CompanionStyleDraft,
} from './types.ts'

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
