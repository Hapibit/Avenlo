/** User-friendly error formatting and browser file upload/download helpers for memory & companion UI. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryDraft } from '@deepseek-ai/dsh-avenlo-memory/types'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import { detectLocaleFromCopy } from './companion-persona-locales.ts'
import { companionSaveErrEn, companionSaveErrZh } from './contract/locales/companion-save-errors.ts'
import type { MemoryKey, NS } from './locales.ts'

const MOOD_DISCLAIMER_ZH = /^(?:当前)?模拟状态(?:随时间回落)?[，,]\s*非用户情绪推断$/u
const MOOD_DISCLAIMER_EN = new RegExp(
  '^(?:current\\s+)?simulated\\s+state[^.]*not\\s+(?:an?\\s+)?(?:evidence\\s+of\\s+)?user\\s+emotion(?:\\s+inference)?\\.?$',
  'iu',
)

/** Suppress default simulation-disclaimer mood reasons while keeping genuine user-facing mood context. */
export function filterUserFacingMoodReason(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '' || MOOD_DISCLAIMER_ZH.test(trimmed) || MOOD_DISCLAIMER_EN.test(trimmed)) return ''
  return trimmed
}

/** Return true when the current mood label already represents a calm baseline state. */
export function isCalmMoodLabel(label: string): boolean {
  return /^(?:平静|calm)$/iu.test(label.trim())
}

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

/** Localized error-hint keys classified from raw LLM or transport error messages. */
export type CompanionTransportErrorKey =
  | 'errLlmNoApiKey'
  | 'errLlmAuth'
  | 'errLlmQuota'
  | 'errLlmRateLimit'
  | 'errLlmServer'
  | 'errLlmTimeout'
  | 'errLlmTransport'

const TRANSPORT_ERROR_RULES: readonly {
  readonly key: CompanionTransportErrorKey
  readonly patterns: readonly RegExp[]
}[] = [
  {
    key: 'errLlmNoApiKey',
    patterns: [
      /尚未配置可用的默认模型|未配置\s*api\s*key/iu,
      /\b(?:no_default_model|no_adapter|auxiliary_model_unavailable|no[_\s-]?api[_\s-]?key|missing[_\s-]?(?:api[_\s-]?key|credential))\b/iu,
      /api[_\s-]?key[^.\n]*(?:missing|not\s+(?:set|configured|found)|empty|required)/iu,
      /(?:not\s+found|404)\s*\(\s*request_id:/iu,
      /后台生成失败[（(]\s*(?:not\s+found|404)/iu,
    ],
  },
  { key: 'errLlmAuth', patterns: [/\b(?:401|403)\b|unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|auth(?:entication)?\s+failed/iu] },
  {
    key: 'errLlmQuota',
    patterns: [/\b402\b|insufficient[_\s-]?(?:balance|quota|funds|credits?)|quota(?:\s+exceeded)?|payment\s+required/iu],
  },
  { key: 'errLlmRateLimit', patterns: [/\b429\b|rate[_\s-]?limit(?:ed)?|too\s+many\s+requests/iu] },
  {
    key: 'errLlmServer',
    patterns: [/\b50[0-4]\b|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout/iu],
  },
  { key: 'errLlmTimeout', patterns: [/\b(?:etimedout|timed?\s*out|timeout)\b/iu] },
  {
    key: 'errLlmTransport',
    patterns: [
      /\b(?:econnrefused|econnreset|enotfound|eai_again|err_invalid_url|ehostunreach|enetunreach|epipe)\b/iu,
      /socket\s+hang\s+up|invalid\s+url|deepseek\s+messages|fetch\s+failed|network\s*error|transport\s+failed/iu,
    ],
  },
]

/**
 * Classify raw LLM, HTTP status, URL, or transport error text without losing readable domain errors.
 * @param raw - Trimmed error message string.
 * @returns Specific localized hint key, `'fallback'` for opaque transport/stack noise, or `undefined` to keep `raw`.
 */
export function classifyRawErrorKey(raw: string): CompanionTransportErrorKey | 'fallback' | undefined {
  const clean = raw.trim()
  if (clean === '' || /\n\s+at\s+/u.test(clean)) return 'fallback'
  for (const rule of TRANSPORT_ERROR_RULES) {
    if (rule.patterns.some(re => re.test(clean))) return rule.key
  }
  if (
    /^(?:typeerror:|error:|networkerror|failed\s+to\s+fetch|load\s+failed|network\s+request\s+failed)/iu.test(clean)
    || /\b(?:abort(?:ed|error)|cannot\s+read\s+propert|is\s+not\s+a\s+function|is\s+not\s+defined)\b/iu.test(clean)
    || /typert\s+gateway:|wire\s+field\s+"|failed\s+boundary\s+validation|\brequest_id\s*:/iu.test(clean)
    || /\bavenlo[A-Z]\w*\.\w+\s+unavailable\b/iu.test(clean)
  ) {
    return 'fallback'
  }
  return undefined
}

/**
 * Map raw transport/LLM/abort exceptions to localized user-facing copy while preserving domain messages.
 * @param error Caught rejection or thrown value.
 * @param fallback Localized fallback copy when no readable message exists or opaque noise is caught.
 * @returns User-readable error detail string.
 */
export function formatFriendlyMemoryError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const raw = error.message.trim()
  const kind = classifyRawErrorKey(raw)
  if (kind === 'fallback') return fallback
  if (kind !== undefined) {
    return detectLocaleFromCopy(fallback) === 'zh' ? companionSaveErrZh[kind] : companionSaveErrEn[kind]
  }
  const isJsRuntimeError = error instanceof TypeError
    || error instanceof ReferenceError
    || error instanceof RangeError
    || error instanceof SyntaxError
    || error instanceof URIError
  if (isJsRuntimeError && !/[\u3400-\u9fff]/u.test(raw)) return fallback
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
  const kind = classifyRawErrorKey(raw)
  if (kind === 'fallback') return t('settingsSaveFailed')
  if (kind !== undefined) return t(kind)
  return raw.trim()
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
