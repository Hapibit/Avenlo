/** User-friendly error formatting and browser file upload/download helpers for memory & companion UI. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { MemoryDraft } from '@deepseek-ai/dsh-avenlo-memory/types'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryKey, NS } from './locales.ts'

/**
 * Attach deterministic unique React keys to items whose natural base key may repeat.
 * Uses an occurrence counter per base key so duplicates never collide.
 */
export function withOccurrenceKeys<T>(
  items: readonly T[],
  baseKeyOf: (item: T) => string,
): readonly { readonly item: T; readonly key: string }[] {
  const counts = new Map<string, number>()
  return items.map((item) => {
    const base = baseKeyOf(item)
    const occurrence = (counts.get(base) ?? 0) + 1
    counts.set(base, occurrence)
    return { item, key: `${base}#${occurrence}` }
  })
}

/** Map a pending memory draft to its user-facing reason locale key. */
export function pendingDraftReasonKey(draft: MemoryDraft): MemoryKey {
  if (draft.draftReason === 'dream-hygiene') return 'pendingReasonDreamHygiene'
  if (draft.draftReason === 'concurrent-conflict') return 'pendingReasonConcurrentConflict'
  if (draft.draftReason === 'oscillation-frozen') return 'pendingReasonOscillationFrozen'
  if (draft.draftReason === 'tool-derived') return 'pendingReasonToolDerived'
  if (draft.source.kind === 'subagent-proposal') return 'pendingReasonSubagent'
  if (draft.replaces !== undefined || (draft.merge !== undefined && draft.merge.length > 0)) {
    return 'pendingReasonConflict'
  }
  if (
    draft.source.kind !== 'owner-ui'
    && (draft.source.sessionId.startsWith('avenlo-pet:') || draft.source.detail.includes('avenlo-pet'))
  ) {
    return 'pendingReasonPet'
  }
  if (needsSensitiveConfirmation(draft.text, draft.source.detail)) {
    return 'pendingReasonSensitive'
  }
  if (draft.scope?.kind === 'global' && defaultScopeKind(draft.text, draft.expiresAt) !== 'global') {
    return 'pendingReasonScopeUpgrade'
  }
  return 'pendingReasonReview'
}

/**
 * Map raw transport/abort exceptions to localized user-facing copy while preserving domain messages.
 * @param error Caught rejection or thrown value.
 * @param fallback Localized fallback copy when no readable message exists or raw transport noise is caught.
 * @returns User-readable error detail string.
 */
export function formatFriendlyMemoryError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const raw = error.message.trim()
  if (raw === '') return fallback
  if (
    /^(?:typeerror:|error:|networkerror|failed\s+to\s+fetch|load\s+failed|network\s+request\s+failed)/iu.test(raw)
    || /\b(?:econnrefused|econnreset|etimedout|timed?\s*out|abort(?:ed|error))\b/iu.test(raw)
  ) {
    return fallback
  }
  return raw
}

/**
 * Map raw companion store validation errors into concise localized guidance while keeping other messages verbatim.
 * @param raw - Raw error message returned by the companion Host save operation.
 * @param t - Localized translator for the memory/companion namespace.
 * @returns User-readable error description.
 */
export function formatCompanionSaveError(raw: string, t: TranslateNS<typeof NS>): string {
  if (/companion:\s*name exceeds UTF-8 byte limit/iu.test(raw)) {
    return t('companionSaveErrNameBytes')
  }
  if (/companion:\s*persona description exceeds UTF-8 byte limit/iu.test(raw)) {
    return t('companionSaveErrDescriptionBytes')
  }
  if (/companion:\s*custom style exceeds UTF-8 byte limit/iu.test(raw)) {
    return t('companionSaveErrCustomStyleBytes')
  }
  if (/companion:\s*too many style words/iu.test(raw)) {
    return t('companionSaveErrTooManyStyleWords')
  }
  if (/companion:\s*style word exceeds UTF-8 byte limit/iu.test(raw)) {
    return t('companionSaveErrStyleWordBytes')
  }
  if (/companion:\s*too many user addresses/iu.test(raw)) {
    return t('companionSaveErrTooManyUserAddresses')
  }
  if (/companion:\s*user address exceeds UTF-8 byte limit/iu.test(raw)) {
    return t('companionSaveErrUserAddressBytes')
  }
  if (/companion:\s*(?:persona record byte limit exceeded|complete domain exceeds \d+ bytes)/iu.test(raw)) {
    return t('companionSaveErrRecordBytes')
  }
  return raw
}

/**
 * Trigger a browser download for a UTF-8 text file and release its object URL afterwards.
 * @param filename - Target download filename.
 * @param content - UTF-8 file contents.
 * @param mimeType - MIME type for the generated Blob.
 */
export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    window.setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  }
}

/**
 * Read a browser File object as UTF-8 text, supporting environments without `File.prototype.text`.
 * @param file - User-selected File object.
 * @returns Resolves to the decoded text contents.
 */
export function readUploadedTextFile(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text()
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '')
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('File read failed'))
    }
    reader.readAsText(file, 'utf-8')
  })
}
