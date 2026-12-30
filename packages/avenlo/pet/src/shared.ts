/** Shared low-level helpers for `@deepseek-ai/dsh-avenlo-pet`. */
import { basename, extname } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetBubbleAction } from './desktop.ts'

export {
  collapseWhitespace,
  hasAsciiControl,
  isRecord,
  pickDefined,
  stripAsciiControls,
} from './pure-helpers.ts'

/** Extract a string `errno.code` from an unknown error object if present. */
export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/**
 * Report truly unexpected fallback errors in `ctx`-less storage/worker helpers while keeping
 * expected errno/abort cleanup paths silent.
 */
export function reportPetUnexpectedFallback(
  scope: string,
  error: unknown,
  allowedCodes?: ReadonlySet<string>,
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const code = errnoCode(error)
  if (code !== undefined && allowedCodes?.has(code) === true) return
  const label = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.warn(`pet: unexpected ${scope} fallback (${label})`)
}

/** Return `true` when `value` is a finite number. */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Return trimmed non-empty string if `value` is a non-blank string, else `undefined`. */
export function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Local `YYYY-M-D` calendar key for daily budget rollovers. */
export function localDayKey(epochMs: number): string {
  const date = new Date(epochMs)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** Insert or refresh a key in a bounded FIFO/LRU `Map` capped at `limit`. */
export function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= limit) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(key, value)
}

/** Insert a value into a bounded `Set`, evicting the oldest entry past `limit`. */
export function addBoundedSet<T>(set: Set<T>, value: T, limit: number): void {
  if (set.has(value)) set.delete(value)
  set.add(value)
  while (set.size > limit) {
    const oldest = set.values().next()
    if (oldest.done) break
    set.delete(oldest.value)
  }
}

const SENSITIVE_FILE_BASENAME_RE = new RegExp(
  [
    '^(?:\\.env(?:\\..+)?|\\.npmrc|\\.netrc|\\.git-credentials',
    'id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?|credentials\\.json|secrets?\\.json|cookies\\.sqlite)$',
  ].join('|'),
  'iu',
)
const SENSITIVE_FILE_EXTS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.jks', '.keystore'])
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.dsh', '.git'])

/** Return `true` if a normalized local file path targets credentials, keys, or secret config dirs. */
export function isSensitiveCredentialPath(normalizedPath: string): boolean {
  const base = basename(normalizedPath)
  if (SENSITIVE_FILE_BASENAME_RE.test(base)) return true
  if (SENSITIVE_FILE_EXTS.has(extname(base).toLowerCase())) return true
  return normalizedPath.split(/[\\/]+/u).some(part => SENSITIVE_DIR_SEGMENTS.has(part.toLowerCase()))
}

/** Build the standard quick-reply chip row (`语音回复`, `打字回`, plus third call/care chip). */
export function buildQuickChatBubbleActions(
  draft: string,
  sessionId?: SessionId | null,
  directAction?: { readonly id: 'feed' | 'drink' | 'sleep'; readonly label: string },
): readonly PetBubbleAction[] {
  const sessionField = sessionId ? { sessionId } : {}
  const third: PetBubbleAction = directAction === undefined
    ? { id: 'start-call', label: '连续通话', ...sessionField }
    : { id: directAction.id, label: directAction.label, ...sessionField }
  return [
    { id: 'voice-reply', label: '语音回复', primary: true, ...sessionField, draft },
    { id: 'quick-chat', label: '打字回', ...sessionField, draft },
    third,
  ]
}

/**
 * Race `promise` against `signal` aborting so hung async calls cannot stall callers forever.
 * Attaches a late-rejection sink on abort so losing promises never escape unhandled.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateRejection?: (error: unknown) => void,
): Promise<T> {
  const toAbortError = (): Error => {
    const reason: unknown = signal.reason
    return reason instanceof Error ? reason : new Error('aborted', { cause: reason })
  }
  if (signal.aborted) {
    void promise.catch((error: unknown) => { onLateRejection?.(error) })
    return Promise.reject(toAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          onLateRejection?.(error)
          return
        }
        settled = true
        reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
      },
    )
  })
}
